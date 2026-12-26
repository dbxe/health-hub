import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { HealthHub } from '../core.ts';
import { openServiceDatabase } from '../db.ts';
import { operationLog, type RequestLog } from '../operations.ts';
import { storage } from '../storage.ts';
import { toolScope, toolsFor } from '../tools.ts';
import { AuthStore, clientAuthMethods, offline, toolScopes } from './auth-store.ts';
import { oauthFor, requireProductionInteractions } from './oauth.ts';
import { json, readBody, RequestLimit, setTrustedProxyHeaders, singleHeader } from './request.ts';

const resourceMetadata = '/.well-known/oauth-protected-resource/mcp';
const issuerMetadata = '/.well-known/oauth-authorization-server';
const paths = new Map([
  [resourceMetadata, 'GET'], ['/.well-known/oauth-protected-resource', 'GET'], [issuerMetadata, 'GET'],
  ['/auth', 'GET'], ['/token', 'POST'], ['/token/revocation', 'POST'], ['/mcp', 'POST'],
]);
const uidRoute = /^\/(auth|interaction)\/([A-Za-z0-9_-]{43})$/;
const requestMs = 15_000;
const maxRequests = 64;

type ServiceOptions = { issuer: string; port: number; features: { devInteractions?: { enabled?: boolean } } };

function issuerURL(value: string): URL {
  const url = URL.parse(value);
  if (!url || url.protocol !== 'https:' || url.origin !== value || url.port
      || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('HEALTH_HUB_ISSUER must be the exact public HTTPS origin.');
  }
  return url;
}

async function listScopedTools(hub: HealthHub): Promise<string[]> {
  const server = toolsFor(hub);
  const client = new Client({ name: 'health-hub-startup', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    const names: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools({ cursor });
      for (const { name } of page.tools) {
        if (!toolScope(name)) throw new Error(`Tool ${name} has no scope mapping.`);
        names.push(name);
      }
      cursor = page.nextCursor;
    } while (cursor);
    return names;
  } finally {
    await client.close();
    await server.close();
  }
}

export async function startService({ issuer, port, features }: ServiceOptions) {
  requireProductionInteractions(features.devInteractions);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid HTTP listener port.');
  const authority = issuerURL(issuer).host;
  const resource = issuer + '/mcp';
  const log = operationLog(storage().home);
  const store = new AuthStore();
  const running = new Set<Promise<void>>();
  try {
    const oauth = await oauthFor(store, { issuer, resource, devInteractions: features.devInteractions });
    const database = openServiceDatabase();
    const hub = new HealthHub(database);
    let toolNames: string[];
    const resourceDocument = { resource, authorization_servers: [issuer], scopes_supported: toolScopes };
    const issuerDocument = {
      issuer, authorization_endpoint: issuer + '/auth', token_endpoint: issuer + '/token',
      revocation_endpoint: issuer + '/token/revocation', response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
      scopes_supported: [...toolScopes, offline], token_endpoint_auth_methods_supported: clientAuthMethods,
      revocation_endpoint_auth_methods_supported: clientAuthMethods, authorization_response_iss_parameter_supported: true,
    };
    function challenge(res: ServerResponse, status: 401 | 403, error?: string, scope?: string): void {
      const fields = [`resource_metadata="${issuer}${resourceMetadata}"`];
      if (error) fields.push(`error="${error}"`);
      if (scope) fields.push(`scope="${scope}"`);
      res.setHeader('WWW-Authenticate', `Bearer ${fields.join(', ')}`);
      json(res, status, error ? { error } : undefined);
    }

    let mcpInFlight = 0;
    let publicInFlight = 0;
    function busy(res: ServerResponse): number {
      res.setHeader('Connection', 'close');
      json(res, 503);
      return 0;
    }

    async function mcp(req: IncomingMessage, res: ServerResponse, details: RequestLog): Promise<number> {
      const authorization = singleHeader(req, 'authorization');
      const token = /^Bearer ([A-Za-z0-9_-]+)$/i.exec(authorization ?? '')?.[1];
      if (!token) {
        challenge(res, 401, req.headersDistinct.authorization ? 'invalid_token' : undefined);
        return 0;
      }
      const scopes = await oauth.authenticate(token);
      if (!scopes) {
        challenge(res, 401, 'invalid_token');
        return 0;
      }
      if (res.writableEnded || res.destroyed) return 0;
      if (mcpInFlight >= maxRequests) return busy(res);
      mcpInFlight++;
      try {
        return await callMcp(req, res, token, details);
      } finally {
        mcpInFlight--;
      }
    }

    async function callMcp(req: IncomingMessage, res: ServerResponse, token: string, details: RequestLog): Promise<number> {
      const body = await readBody(req, 1024 * 1024);
      let payload: unknown;
      try { payload = JSON.parse(body); } catch { /* The SDK handles JSON parse errors. */ }
      // Recheck after the upload so a slow body cannot preserve expired or revoked permission.
      const current = await oauth.authenticate(token);
      if (!current) {
        challenge(res, 401, 'invalid_token');
        return 0;
      }
      let count = 0;
      for (const message of Array.isArray(payload) ? payload : [payload]) {
        const call = CallToolRequestSchema.safeParse(message);
        if (!call.success) continue;
        const { name } = call.data.params;
        details.tool ??= toolNames.find(registered => registered === name) ?? 'unknown';
        const required = toolScope(name);
        if (!required) {
          json(res, 403, { error: 'unmapped_tool' });
          return 0;
        }
        if (!current.has(required)) {
          challenge(res, 403, 'insufficient_scope', required);
          return 0;
        }
        count++;
      }
      // The Node wrapper passes the body directly when supplied; the SDK owns JSON-RPC and negotiation.
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      const mcpServer = toolsFor(hub);
      try {
        await mcpServer.connect(transport);
        // A parsed null is deliberate here: the original stream has already been consumed.
        await transport.handleRequest(req, res, payload ?? null);
      } finally {
        await mcpServer.close();
      }
      return count;
    }

    async function dispatch(req: IncomingMessage, res: ServerResponse, path: string, uid: RegExpExecArray | null,
      details: RequestLog): Promise<number> {
      const host = singleHeader(req, 'host')?.toLowerCase();
      const origin = singleHeader(req, 'origin');
      if (host !== authority && host !== authority + ':443') {
        json(res, 400);
        return 0;
      }
      if (req.headersDistinct.origin && origin !== issuer) {
        json(res, 403);
        return 0;
      }
      const allowed = paths.get(path) ?? (uid ? uid[1] === 'auth' ? 'GET' : 'GET, POST' : undefined);
      if (!allowed) {
        json(res, 404);
        return 0;
      }
      if (!allowed.split(', ').includes(req.method ?? '')) {
        if (uid) {
          setTrustedProxyHeaders(req, authority);
          if (!await oauth.knownInteraction(req, res, uid[1]!, uid[2]!)) {
            json(res, 404);
            return 0;
          }
        }
        res.setHeader('Allow', allowed);
        json(res, 405);
        return 0;
      }
      if (path === '/mcp') return mcp(req, res, details);
      if (path === issuerMetadata) json(res, 200, issuerDocument);
      else if (path.startsWith('/.well-known/')) json(res, 200, resourceDocument);
      else {
        if ((req.headersDistinct.authorization?.length ?? 0) > 1) {
          json(res, 400);
          return 0;
        }
        setTrustedProxyHeaders(req, authority);
        if (uid?.[1] === 'interaction') await oauth.interact(req, res, uid[2]!);
        else await oauth.dispatch(req, res, path, uid?.[2], details.token);
      }
      return 0;
    }

    const server = createServer({
      requestTimeout: requestMs, headersTimeout: requestMs, connectionsCheckingInterval: 1000, maxHeaderSize: 16 * 1024,
    }, (req, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('X-Frame-Options', 'DENY');
      const path = req.url?.split('?')[0] ?? '';
      const uid = uidRoute.exec(path);
      const details: RequestLog = path === '/token' ? { token: { grant_type: 'other' } } : {};
      const record = log.start(paths.has(path) ? path : uid ? uid[1]! : 'unknown-route', details);
      const publicRequest = path !== '/mcp' || req.method !== 'POST';
      if (publicRequest && publicInFlight >= maxRequests) {
        busy(res);
        record('503', 0);
        return;
      }
      if (publicRequest) publicInFlight++;
      const timeout = setTimeout(() => {
        if (!res.headersSent) {
          res.setHeader('Connection', 'close');
          // End a partially uploaded request after flushing the timeout response.
          res.once('finish', () => req.destroy());
          json(res, 408);
        } else res.destroy();
      }, requestMs);
      const task = dispatch(req, res, path, uid, details).then(count => {
        record(res.destroyed && !res.writableFinished ? 'disconnected' : String(res.statusCode), count);
      }, (error: unknown) => {
        if (!res.headersSent && !res.destroyed) {
          res.setHeader('Connection', 'close');
          json(res, error instanceof RequestLimit ? error.status : 500);
        }
        record(res.destroyed || !res.writableEnded ? 'disconnected' : String(res.statusCode), 0);
      }).finally(() => {
        clearTimeout(timeout);
        if (publicRequest) publicInFlight--;
        running.delete(task);
      });
      running.add(task);
    });
    server.maxConnections = 256;
    try {
      toolNames = await listScopedTools(hub);
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
    } catch (error) {
      database.close();
      throw error;
    }
    return {
      server,
      async close() {
        await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        await Promise.allSettled(running);
        database.close();
        store.close();
      },
    };
  } catch (error) {
    store.close();
    throw error;
  }
}
