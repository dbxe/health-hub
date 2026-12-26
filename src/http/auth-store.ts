import { generateKeyPairSync, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { lstatSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { Adapter, AdapterPayload, JWKS } from 'oidc-provider';
import { enableWal, openDatabase } from '../db.ts';
import { privatePath } from '../private-storage.ts';
import { authorizationDatabase, storage } from '../storage.ts';

export const owner = 'owner';
export const offline = 'offline_access';
export const toolScopes = ['health.read', 'health.write'] as const;
export const clientAuthMethods = ['client_secret_basic', 'client_secret_post'] as const;
export const refreshLifetime = 90 * 86_400;
export const codeLifetime = 60;
export const interactionLifetime = 300;

type ToolScope = typeof toolScopes[number];
type ClientAuthMethod = typeof clientAuthMethods[number];
export type StaticClient = {
  id: string; redirect: string; secret: string; ceiling: 'read' | 'write'; method: ClientAuthMethod;
};
type Verifier = { salt: string; hash: string };
type Keys = { cookie: string; jwks: JWKS };
export type Exchange = { refreshScope?: string; revoked?: boolean; protectedByTransaction: boolean };

function derive(secret: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(secret, salt, 32, (error, key) => error ? reject(error) : resolve(key));
  });
}
const clock = () => Math.floor(Date.now() / 1000);
const secretSyntax = /^[0-9a-f]{64}$/;

export function approvedScopes(requested: Iterable<string>, ceiling: StaticClient['ceiling']): ToolScope[] {
  const scopes = new Set(requested);
  return toolScopes.filter(scope => scopes.has(scope) && (scope === 'health.read' || ceiling === 'write'));
}

export async function makeVerifier(secret: string): Promise<Verifier> {
  if (!secretSyntax.test(secret)) throw new Error('Enter a locally generated 32-byte random secret as 64 lowercase hex digits.');
  const salt = randomBytes(32).toString('hex');
  return { salt, hash: (await derive(secret, salt)).toString('hex') };
}

export async function matchesVerifier(secret: string, verifier: Verifier): Promise<boolean> {
  if (!secretSyntax.test(secret)) return false;
  return timingSafeEqual(await derive(secret, verifier.salt), Buffer.from(verifier.hash, 'hex'));
}

export class AuthStore {
  private db: DatabaseSync;

  constructor(create = false) {
    const dir = join(storage().home, 'auth');
    if (create && !lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o700 });
    privatePath(dir, 0o700, false);
    const file = join(dir, authorizationDatabase);
    if (create && !lstatSync(file, { throwIfNoEntry: false })) writeFileSync(file, '', { flag: 'wx', mode: 0o600 });
    privatePath(file, 0o600, false);
    this.db = openDatabase(file);
    try {
      enableWal(this.db);
      if (create) this.db.exec(`
        CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS clients (
          id TEXT PRIMARY KEY, redirect TEXT NOT NULL, secret TEXT NOT NULL UNIQUE,
          ceiling TEXT NOT NULL CHECK (ceiling IN ('read', 'write')),
          method TEXT NOT NULL CHECK (method IN ('client_secret_basic', 'client_secret_post'))
        ) STRICT;
        CREATE TABLE IF NOT EXISTS models (
          kind TEXT NOT NULL, id TEXT NOT NULL, grant_id TEXT, uid TEXT, expires INTEGER NOT NULL, next_check INTEGER NOT NULL DEFAULT 0,
          payload TEXT NOT NULL, PRIMARY KEY(kind, id)
        ) STRICT;
        CREATE INDEX IF NOT EXISTS models_grant ON models(grant_id);
        CREATE INDEX IF NOT EXISTS models_uid ON models(kind, uid);
        CREATE INDEX IF NOT EXISTS models_expiry ON models(expires);
      `);
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void { this.db.close(); }

  begin(): void { this.db.exec('BEGIN IMMEDIATE'); }

  finish(commit: boolean): void { this.db.exec(commit ? 'COMMIT' : 'ROLLBACK'); }

  private setting<T>(key: string): T | undefined {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    return typeof row?.value === 'string' ? JSON.parse(row.value) as T : undefined;
  }

  private saveSetting(key: string, value: unknown): void {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  enrolledVerifier(): Verifier | undefined {
    const verifier = this.setting<Verifier>('owner');
    if (verifier === undefined) return;
    if (!verifier || !secretSyntax.test(verifier.hash) || !secretSyntax.test(verifier.salt)) {
      throw new Error('Enroll the owner with hh auth enroll-owner.');
    }
    return verifier;
  }

  verifier(): Verifier {
    const verifier = this.enrolledVerifier();
    if (verifier === undefined) throw new Error('Enroll the owner with hh auth enroll-owner.');
    return verifier;
  }

  keys(): Keys {
    const keys = this.setting<Keys>('keys');
    if (!keys || !secretSyntax.test(keys.cookie) || !keys.jwks.keys.length) {
      throw new Error('Enroll the owner with hh auth enroll-owner.');
    }
    return keys;
  }

  enrollOwner(verifier: Verifier): void {
    this.begin();
    try {
      // An approval in progress loses its interaction as well as any grant already issued.
      this.db.exec('DELETE FROM models');
      if (!this.setting('keys')) {
        const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        this.saveSetting('keys', {
          cookie: randomBytes(32).toString('hex'),
          jwks: { keys: [{ ...privateKey.export({ format: 'jwk' }), use: 'sig', alg: 'ES256' }] },
        });
      }
      this.saveSetting('owner', verifier);
      this.finish(true);
    } catch (error) {
      this.finish(false);
      throw error;
    }
  }

  addClient(id: string, redirect: string, ceiling: StaticClient['ceiling'], method: ClientAuthMethod): string {
    const url = URL.parse(redirect);
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(id) || !url || url.protocol !== 'https:'
        || url.username || url.password || redirect.includes('#') || redirect.includes('*') || redirect !== url.href) {
      throw new Error('Use a client ID and its exact canonical HTTPS redirect URI.');
    }
    const secret = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO clients VALUES (?, ?, ?, ?, ?)').run(id, redirect, secret, ceiling, method);
    return secret;
  }

  clients(): StaticClient[] {
    return this.db.prepare('SELECT * FROM clients ORDER BY id').all() as StaticClient[];
  }

  client(id: string): StaticClient | undefined {
    return this.db.prepare('SELECT * FROM clients WHERE id = ?').get(id) as StaticClient | undefined;
  }

  setCeiling(id: string, ceiling: StaticClient['ceiling']): void {
    this.begin();
    try {
      const client = this.client(id);
      if (!client) throw new Error('Unknown client ID.');
      this.db.prepare('UPDATE clients SET ceiling = ? WHERE id = ?').run(ceiling, id);
      if (client.ceiling === 'write' && ceiling === 'read') {
        const writes = this.db.prepare(`
          SELECT model.id FROM models AS model
           WHERE kind = 'Grant' AND json_extract(payload, '$.clientId') = ?
             AND EXISTS (
               SELECT 1 FROM json_each(payload, '$.resources')
                WHERE instr(' ' || value || ' ', ' health.write ') > 0
             )
        `).all(id);
        for (const grant of writes) this.removeGrant(String(grant.id));
      }
      this.finish(true);
    } catch (error) {
      this.finish(false);
      throw error;
    }
  }

  grants(): { id: string; client: string; expires: string }[] {
    return this.db.prepare(`
      SELECT grant_row.id, json_extract(grant_row.payload, '$.clientId') AS client, grant_row.expires
        FROM models AS grant_row WHERE grant_row.kind = 'Grant' AND grant_row.expires > :now
        AND EXISTS (
          SELECT 1 FROM models AS token WHERE token.grant_id = grant_row.id
            AND token.kind IN ('AccessToken', 'RefreshToken') AND token.expires > :now
        )
        ORDER BY grant_row.expires, grant_row.id
    `).all({ now: clock() }).map(row => ({
      id: String(row.id), client: String(row.client), expires: new Date(Number(row.expires) * 1000).toISOString(),
    }));
  }

  private removeGrant(id: string): number {
    return Number(this.db.prepare(`
      DELETE FROM models WHERE (kind = 'Grant' AND id = ?) OR grant_id = ?
    `).run(id, id).changes);
  }

  revoke(id: string): boolean {
    return this.removeGrant(id) > 0;
  }

  prune(): void {
    this.db.prepare('DELETE FROM models WHERE expires <= ?').run(clock());
    // Earlier releases could leave an unredeemed grant with a longer TTL than its code.
    this.db.exec(`
      DELETE FROM models AS grant_row WHERE grant_row.kind = 'Grant' AND NOT EXISTS (
        SELECT 1 FROM models AS descendant WHERE descendant.grant_id = grant_row.id
          AND descendant.kind IN ('AuthorizationCode', 'AccessToken', 'RefreshToken')
      )
    `);
  }

  approvalWait(uid: string, reserve = false): number {
    const now = Number(process.hrtime.bigint() / 1_000_000n);
    const row = this.db.prepare("SELECT next_check FROM models WHERE kind = 'Interaction' AND id = ?").get(uid);
    const remaining = Number(row?.next_check ?? 0) - now;
    // The monotonic clock is shared across processes on this boot. Rebase a deadline from an earlier boot or wall-clock version.
    if (remaining > 1000 || (remaining <= 0 && reserve)) {
      this.db.prepare("UPDATE models SET next_check = ? WHERE kind = 'Interaction' AND id = ?").run(now + 1000, uid);
    }
    return Math.max(0, Math.min(1000, remaining));
  }

  private payload(kind: string, key: 'id' | 'uid', value: string): AdapterPayload | undefined {
    const row = this.db.prepare(`
      SELECT payload FROM models WHERE kind = ? AND ${key} = ? AND expires > ?
    `).get(kind, value, clock());
    return typeof row?.payload === 'string' ? JSON.parse(row.payload) as AdapterPayload : undefined;
  }

  adapter(kind: string, currentExchange: () => Exchange | undefined): Adapter {
    return {
      upsert: async (id, payload, expiresIn) => {
        const exchange = currentExchange();
        const expires = payload.exp ?? clock() + (expiresIn ?? 0);
        if (kind === 'AuthorizationCode' || kind === 'AccessToken' || kind === 'RefreshToken') {
          if (!exchange?.protectedByTransaction || !payload.grantId) throw new Error('Credential save outside grant transaction.');
          if (kind === 'RefreshToken' && exchange.refreshScope !== undefined) payload.scope = exchange.refreshScope;
          const result = this.db.prepare(`
            UPDATE models SET expires = max(expires, :expiry), payload = json_set(payload, '$.exp', max(expires, :expiry))
              WHERE kind = 'Grant' AND id = :id
          `).run({ expiry: expires, id: payload.grantId });
          if (result.changes !== 1) throw new Error('Credential grant missing.');
        }
        this.db.prepare(`
          INSERT INTO models (kind, id, grant_id, uid, expires, payload) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(kind, id) DO UPDATE SET
            grant_id = excluded.grant_id, uid = excluded.uid, expires = excluded.expires, payload = excluded.payload
        `).run(kind, id, payload.grantId ?? null, payload.uid ?? null, expires, JSON.stringify(payload));
      },
      find: async id => this.payload(kind, 'id', id),
      findByUid: async uid => this.payload(kind, 'uid', uid),
      findByUserCode: async () => undefined,
      consume: async id => {
        this.db.prepare(`
          UPDATE models SET payload = json_set(payload, '$.consumed', ?) WHERE kind = ? AND id = ?
        `).run(clock(), kind, id);
      },
      destroy: async id => { this.db.prepare('DELETE FROM models WHERE kind = ? AND id = ?').run(kind, id); },
      revokeByGrantId: async id => { this.db.prepare('DELETE FROM models WHERE kind = ? AND grant_id = ?').run(kind, id); },
    };
  }
}
