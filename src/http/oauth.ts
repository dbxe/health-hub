import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import z from 'zod';
import type { Configuration, Interaction, KoaContextWithOIDC } from 'oidc-provider';
import type { TokenLog } from '../operations.ts';
import {
  approvedScopes, AuthStore, clientAuthMethods, codeLifetime, interactionLifetime, matchesVerifier, offline,
  owner, refreshLifetime, toolScopes, type Exchange,
} from './auth-store.ts';
import { json, readBody, singleHeader } from './request.ts';

// The provider has opt-in debug namespaces that include OAuth state and paths.
delete process.env.DEBUG;
const { default: Provider, errors, interactionPolicy } = await import('oidc-provider');

export const accessLifetime = 1800;
const ownerPrompt = 'owner_approval';
const allScopes = [...toolScopes, offline];
// Keep provider messages and request-derived values out of the operation log.
const tokenError = z.enum([
  'invalid_request', 'invalid_client', 'invalid_grant', 'unauthorized_client', 'unsupported_grant_type',
  'invalid_scope', 'invalid_target', 'invalid_dpop_proof', 'use_dpop_nonce', 'server_error', 'temporarily_unavailable',
]);
const interactionParams = z.object({
  client_id: z.string(),
  redirect_uri: z.string(),
  scope: z.string(),
  hh_tool_scope: z.string(),
  resource: z.string(),
});

type OAuthRequest = IncomingMessage & { body?: Record<string, string | string[]> };
type RequestPolicy = { resource: string; issuer: string; devInteractions?: { enabled?: boolean } };
type ProviderWork = Exchange & {
  invalidTarget?: boolean; invalidScope?: boolean; serverError?: boolean; resumeUid?: string; refreshToken?: string; tokenLog?: TokenLog;
};

function validTarget(values: string[], resource: string, required: boolean): boolean {
  return values.length === 0 ? !required : values.length === 1 && values[0] === resource;
}

function isForm(req: IncomingMessage): boolean {
  return singleHeader(req, 'content-type')?.split(';')[0]?.trim().toLowerCase() === 'application/x-www-form-urlencoded';
}

function safeText(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

function approvalPage(res: ServerResponse, heading: string, content: string, destination?: string): void {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', `default-src 'none'; form-action 'self'${destination ? ` ${destination}` : ''}; frame-ancestors 'none'; base-uri 'none'`);
  res.end(`<!doctype html><html lang="en"><meta charset="utf-8"><title>${safeText(heading)}</title>
<main><h1>${safeText(heading)}</h1>
${content}</main></html>`);
}

function expiredApproval(res: ServerResponse): void {
  res.statusCode = 404;
  approvalPage(res, 'This approval request has expired', '<p>Start the connection again from your assistant.</p>');
}

function formResponse(res: ServerResponse, client: string, redirect: string, scopes: string[], csrf: string, uid: string): void {
  const callback = new URL(redirect);
  const destination = callback.origin + callback.pathname.replaceAll(';', '%3B').replaceAll(',', '%2C');
  approvalPage(res, 'Approve health-hub access', `<p>Client and health-data recipient: <strong>${safeText(client)}</strong></p>
<p>Exact redirect: <strong>${safeText(redirect)}</strong></p>
<p>Tool permissions: <strong>${scopes.filter(scope => scope !== offline).join(' ')}</strong></p>
<p>Offline renewal: <strong>${scopes.includes(offline) ? 'requested and included if you approve' : 'not requested'}</strong></p>
<p>Approval requests expire after ${interactionLifetime / 60} minutes.</p>
<form method="post" action="/interaction/${uid}">
<input type="hidden" name="csrf" value="${csrf}">
<label>Owner approval secret <input type="password" name="secret" maxlength="64" autocomplete="off"></label>
<button name="decision" value="approve">Approve</button>
<button name="decision" value="deny">Deny</button>
</form>`, destination);
}

export function requireProductionInteractions(settings: RequestPolicy['devInteractions']): asserts settings is { enabled: false } {
  if (settings?.enabled !== false) throw new Error('Production requires features.devInteractions.enabled to be explicitly false.');
}

export async function oauthFor(store: AuthStore, policy: RequestPolicy) {
  requireProductionInteractions(policy.devInteractions);
  const { issuer, resource } = policy;
  const keys = store.keys();
  store.verifier();
  const clients = store.clients();
  if (!clients.length) throw new Error('Enroll at least one static OAuth client with hh auth add-client.');
  const enabledClients = new Set(clients.map(client => client.id));
  const approvals = new Set<string>();
  const requestWork = new WeakMap<IncomingMessage, ProviderWork>();
  // A connection is shared by requests, so no other request may observe uncommitted adapter writes.
  let tail: Promise<unknown> = Promise.resolve();
  function serial<T>(fn: () => Promise<T>): Promise<T> {
    const work = tail.then(fn);
    tail = work.catch(() => {});
    return work;
  }
  let current: ProviderWork | undefined;
  let lastPrune = -Infinity;

  function tidy(): void {
    const now = Date.now();
    if (now < lastPrune || now - lastPrune >= 60_000) {
      store.prune();
      lastPrune = now;
    }
  }

  const interaction = interactionPolicy.base();
  interaction.clear();
  for (const name of ['login', 'consent']) interaction.add(new interactionPolicy.Prompt({ name, requestable: true }));
  // Only the result of the bound, approved interaction can satisfy this check on the resume route.
  interaction.add(new interactionPolicy.Prompt({ name: ownerPrompt }, new interactionPolicy.Check(
    'owner_proof', 'Fresh owner approval is required', 'interaction_required',
    ctx => ctx.oidc.route !== 'resume' || ctx.oidc.result?.login?.accountId !== owner || !ctx.oidc.result?.consent,
  )), 0);

  const cookies = { signed: true, secure: true, httpOnly: true, sameSite: 'lax' } as const;
  const configuration: Configuration = {
    adapter: name => store.adapter(name, () => current),
    jwks: keys.jwks,
    clients: clients.map(client => ({
      client_id: client.id, client_name: client.id, client_secret: client.secret, redirect_uris: [client.redirect],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: client.method,
      id_token_signed_response_alg: 'ES256',
    })),
    cookies: { keys: [keys.cookie], long: cookies, short: cookies },
    responseTypes: ['code'],
    scopes: [offline],
    clientAuthMethods,
    enableHttpPostMethods: false,
    allowOmittingSingleRegisteredRedirectUri: false,
    routes: { authorization: '/auth', token: '/token', revocation: '/token/revocation' },
    clockTolerance: 0,
    ttl: {
      Interaction: interactionLifetime, Session: interactionLifetime, AuthorizationCode: codeLifetime,
      AccessToken: accessLifetime, RefreshToken: refreshLifetime,
      Grant: codeLifetime,
    },
    pkce: { required: () => true },
    expiresWithSession: () => false,
    issueRefreshToken: (_ctx, _client, code) => code.scopes.has(offline),
    rotateRefreshToken: true,
    revokeGrantPolicy: () => true,
    extraTokenClaims: () => ({ issuer }),
    findAccount: (_ctx, id) => id === owner ? { accountId: owner, claims: () => ({ sub: owner }) } : undefined,
    renderError: (ctx, out) => { ctx.body = { error: out.error }; },
    extraParams: {
      resource: (ctx, value) => {
        if (value !== resource || !validTarget(new URLSearchParams(ctx.querystring).getAll('resource'), resource, true)) {
          throw new errors.InvalidTarget('Supply the exact single resource indicator');
        }
      },
      hh_tool_scope: null,
      scope: (ctx, _value, client) => {
        // The provider drops offline_access without prompt=consent. The owner form supplies that consent.
        const raw = new URLSearchParams(ctx.querystring).get('scope') ?? 'health.read';
        const scopes = raw.split(' ');
        if (!scopes.every(scope => allScopes.some(known => known === scope))) {
          throw new errors.InvalidScope('Unknown scope', '');
        }
        const enrolled = store.client(client.clientId);
        const tools = enrolled ? approvedScopes(scopes, enrolled.ceiling) : [];
        if (!tools.length) {
          throw new errors.InvalidScope('No eligible health scope', '');
        }
        if (!ctx.oidc.params) throw new errors.InvalidScope('Missing authorization parameters', '');
        ctx.oidc.params.scope = raw;
        ctx.oidc.params.hh_tool_scope = tools.join(' ');
      },
    },
    features: {
      devInteractions: policy.devInteractions,
      userinfo: { enabled: false },
      revocation: { enabled: true, allowedPolicy: (_ctx, client, token) => client.clientId === token.clientId },
      resourceIndicators: {
        enabled: true,
        useGrantedResource: () => true,
        getResourceServerInfo: (ctx, indicated) => {
          if (indicated !== resource || Array.isArray(ctx.oidc.params?.resource)) {
            throw new errors.InvalidTarget('Supply the exact single resource indicator');
          }
          return { scope: toolScopes.join(' '), audience: resource, accessTokenFormat: 'opaque', accessTokenTTL: accessLifetime };
        },
      },
    },
    interactions: { policy: interaction, url: (_ctx, details) => `/interaction/${details.uid}` },
    loadExistingGrant: async ctx => {
      if (ctx.oidc.route !== 'resume') return;
      const params = interactionParams.parse(ctx.oidc.entities.Interaction?.params);
      const approved = ctx.oidc.result?.consent?.scopes;
      const enrolled = store.client(params.client_id);
      if (typeof approved !== 'string' || !enrolled) throw new errors.AccessDenied();
      const scopes = new Set(approved.split(' '));
      const permitted = approvedScopes(params.hh_tool_scope.split(' '), enrolled.ceiling);
      if (!permitted.length || permitted.join(' ') !== params.hh_tool_scope
          || permitted.join(' ') !== [...scopes].filter(scope => scope !== offline).join(' ')) {
        throw new errors.AccessDenied();
      }
      const grant = new ctx.oidc.provider.Grant({ accountId: owner, clientId: params.client_id });
      grant.addResourceScope(resource, permitted);
      if (scopes.has(offline)) grant.addOIDCScope(offline);
      await grant.save();
      return grant;
    },
  };
  const provider = new Provider(issuer, configuration);
  for (const client of clients) await provider.Client.find(client.id);
  provider.proxy = true;
  provider.silent = true;
  provider.on('grant.revoked', ctx => {
    const work = requestWork.get(ctx.req);
    if (work) work.revoked = true;
  });
  provider.on('server_error', ctx => {
    const work = requestWork.get(ctx.req);
    if (work) work.serverError = true;
  });
  provider.use(async (context, next) => {
    const ctx = context as KoaContextWithOIDC;
    const work = requestWork.get(ctx.req);
    if (!work) return;
    await serial(async () => {
      if (ctx.res.destroyed) return;
      tidy();
      store.begin();
      current = work;
      work.protectedByTransaction = true;
      let commit = false;
      try {
        if (work.resumeUid) {
          const details = await provider.Interaction.find(work.resumeUid);
          if (!details?.result || details.prompt.name !== ownerPrompt) {
            ctx.status = 404;
            return;
          }
        }
        const parameterError = work.invalidTarget ? 'invalid_target' : work.invalidScope ? 'invalid_scope' : undefined;
        const body = (ctx.req as OAuthRequest).body;
        const spent = work.refreshToken && await provider.RefreshToken.find(work.refreshToken);
        if (body && spent && spent.consumed) {
          // Let the pinned handler authenticate the client and revoke the spent family
          // before ancillary scope/resource parameters could reject the exchange.
          delete body.scope;
          delete body.resource;
        } else if (parameterError) {
          ctx.status = 400;
          ctx.body = { error: parameterError };
          return;
        }
        await next();
        if (parameterError && !work.revoked && !work.serverError) {
          // A caller that could not authenticate the replay gets the normal parameter refusal.
          ctx.remove('WWW-Authenticate');
          ctx.status = 400;
          ctx.body = { error: parameterError };
        }
        // The provider's replay handler deliberately revokes the live family before returning invalid_grant.
        commit = !work.serverError && (ctx.status < 400 || work.revoked === true);
      } finally {
        current = undefined;
        store.finish(commit);
      }
    });
    if (work.tokenLog && ctx.status >= 400 && !ctx.res.headersSent && !ctx.res.destroyed) {
      const body: unknown = ctx.body;
      if (body && typeof body === 'object' && 'error' in body) {
        work.tokenLog.oauth_error = tokenError.safeParse(body.error).data;
      }
    }
  });

  function csrfFor(uid: string): string {
    return createHmac('sha256', keys.cookie).update('owner-csrf:').update(uid).digest('base64url');
  }

  async function boundInteraction(req: IncomingMessage, res: ServerResponse, uid: string): Promise<Interaction | undefined> {
    try {
      const details = await provider.interactionDetails(req, res);
      if (details.uid === uid && details.prompt.name === ownerPrompt && !details.result) return details;
    } catch (error) {
      if (!(error instanceof errors.SessionNotFound)) throw error;
    }
  }

  async function handleInteraction(req: IncomingMessage, res: ServerResponse, uid: string): Promise<void> {
    if (req.method === 'POST' && singleHeader(req, 'origin') !== issuer) return json(res, 403);
    if (req.method === 'POST' && !isForm(req)) return json(res, 400);
    const body = req.method === 'POST' ? await readBody(req, 4096) : undefined;
    const form = body === undefined ? undefined : new URLSearchParams(body);
    const reservation = await serial(async () => {
      const details = await boundInteraction(req, res, uid);
      if (!details) return expiredApproval(res);
      const params = interactionParams.parse(details.params);
      const client = store.client(params.client_id);
      if (!client || !enabledClients.has(client.id) || params.redirect_uri !== client.redirect || params.resource !== resource) {
        return json(res, 404);
      }
      const requested = params.scope.split(' ');
      const scopes: string[] = approvedScopes(params.hh_tool_scope.split(' '), client.ceiling);
      if (!scopes.length || scopes.join(' ') !== params.hh_tool_scope) return json(res, 404);
      if (requested.includes(offline)) scopes.push(offline);
      const csrf = csrfFor(uid);
      if (!form) return formResponse(res, client.id, client.redirect, scopes, csrf, uid);
      const supplied = Buffer.from(form.get('csrf') ?? '');
      if (form.getAll('csrf').length !== 1 || supplied.length !== csrf.length || !timingSafeEqual(supplied, Buffer.from(csrf))) {
        return json(res, 403);
      }
      const decision = form.get('decision');
      if (form.getAll('decision').length !== 1 || (decision !== 'approve' && decision !== 'deny')) return json(res, 400);
      const wait = decision === 'approve' ? store.approvalWait(uid) : 0;
      if (wait) {
        res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
        return json(res, 429, { retry_after_ms: wait });
      }
      if (approvals.has(uid)) return json(res, 503);
      if (decision === 'deny') {
        await provider.interactionFinished(req, res, { error: 'access_denied' }, { mergeWithLastSubmission: false });
        return;
      }
      if (form.getAll('secret').length !== 1) return json(res, 400);
      store.approvalWait(uid, true);
      approvals.add(uid);
      return { scopes, verifier: store.verifier(), secret: form.get('secret') ?? '' };
    });
    if (!reservation) return;
    try {
      const matches = await matchesVerifier(reservation.secret, reservation.verifier);
      if (res.destroyed) return;
      await serial(async () => {
        store.begin();
        let commit = false;
        try {
          if (!await boundInteraction(req, res, uid)) return expiredApproval(res);
          if (store.verifier().hash !== reservation.verifier.hash) return json(res, 404);
          if (!matches) {
            const wait = store.approvalWait(uid);
            res.setHeader('Retry-After', String(Math.ceil(wait / 1000)));
            return json(res, 429, { retry_after_ms: wait });
          }
          const redirect = await provider.interactionResult(req, res, {
            login: { accountId: owner, remember: false }, consent: { scopes: reservation.scopes.join(' ') },
          }, { mergeWithLastSubmission: false });
          store.finish(true);
          commit = true;
          res.writeHead(303, { Location: redirect, 'Content-Length': '0' }).end();
        } finally {
          if (!commit) store.finish(false);
        }
      });
    } finally {
      approvals.delete(uid);
    }
  }

  async function interact(req: IncomingMessage, res: ServerResponse, uid: string): Promise<void> {
    try {
      await handleInteraction(req, res, uid);
    } catch (error) {
      // The provider also checks the interaction when saving the result.
      if (!(error instanceof errors.SessionNotFound)) throw error;
      expiredApproval(res);
    }
  }

  function resumeCookie(req: IncomingMessage, res: ServerResponse): string | undefined {
    return provider.createContext(req, res).cookies.get(provider.cookieName('resume'), cookies);
  }

  async function knownInteraction(req: IncomingMessage, res: ServerResponse, kind: string, uid: string): Promise<boolean> {
    return serial(async () => kind === 'interaction'
      ? Boolean(await boundInteraction(req, res, uid))
      : resumeCookie(req, res) === uid && Boolean(await provider.Interaction.find(uid)));
  }

  async function dispatch(req: OAuthRequest, res: ServerResponse, path: string, uid?: string, tokenLog?: TokenLog): Promise<void> {
    const work: ProviderWork = { protectedByTransaction: false, tokenLog };
    // The resume route checks the cookie internally, but its router does not bind the cookie to the URL segment.
    if (uid && resumeCookie(req, res) !== uid) return json(res, 404);
    if (path === '/token' || path === '/token/revocation') {
      if (!isForm(req)) {
        if (tokenLog) tokenLog.oauth_error = 'invalid_request';
        return json(res, 400, { error: 'invalid_request' });
      }
      const form = new URLSearchParams(await readBody(req, 16 * 1024));
      const body: Record<string, string | string[]> = Object.create(null);
      for (const name of new Set(form.keys())) {
        const values = form.getAll(name);
        body[name] = values.length === 1 ? values[0]! : values;
      }
      req.body = body;
      if (tokenLog && (body.grant_type === 'authorization_code' || body.grant_type === 'refresh_token')) {
        tokenLog.grant_type = body.grant_type;
      }
      if (path === '/token') {
        work.invalidTarget = !validTarget(form.getAll('resource'), resource, false);
        if (body.grant_type === 'refresh_token') {
          if (typeof body.refresh_token === 'string') work.refreshToken = body.refresh_token;
          if (typeof body.scope === 'string') {
            const scopes = body.scope.split(' ');
            work.invalidScope = !scopes.every(scope => allScopes.some(known => known === scope))
              || !scopes.some(scope => toolScopes.some(known => known === scope));
            if (!work.invalidScope) work.refreshScope = [...new Set(scopes)].join(' ');
          }
        }
      }
    }
    work.resumeUid = uid;
    requestWork.set(req, work);
    await callback(req, res);
  }

  const callback = provider.callback();

  async function authenticate(token: string) {
    return serial(async () => {
      const access = await provider.AccessToken.find(token);
      if (!access?.clientId || access.tokenType !== 'Bearer' || access.accountId !== owner || access.aud !== resource
          || access.extra?.issuer !== issuer || !access.grantId || !enabledClients.has(access.clientId)) return;
      const grant = await provider.Grant.find(access.grantId);
      const client = store.client(access.clientId);
      if (!grant || !client || grant.accountId !== owner || grant.clientId !== access.clientId) return;
      const permitted = new Set(grant.getResourceScope(resource).split(' '));
      const scopes = approvedScopes([...access.scopes].filter(scope => permitted.has(scope)), client.ceiling);
      if (scopes.length) return new Set(scopes);
    });
  }

  return { interact, dispatch, authenticate, knownInteraction };
}
