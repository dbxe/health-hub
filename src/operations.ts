import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, constants, lstatSync, openSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { logGenerations, type operationalLogs } from './storage.ts';
import { privatePath } from './private-storage.ts';

const logSize = 5 * 1024 * 1024;

export type TokenLog = {
  grant_type: 'authorization_code' | 'refresh_token' | 'other';
  oauth_error?: string;
};

export type RequestLog = { token?: TokenLog; tool?: string };

export function operationLog(home: string, name: typeof operationalLogs[number] = 'operations.log') {
  const file = join(home, 'logs', name);
  const path = (index: number) => index === 0 ? file : `${file}.${index}`;
  return {
    start(operation: string, details?: RequestLog) {
      const run_id = randomUUID();
      const start = performance.now();
      return (result: string, count: number, snapshot_id?: string) => {
        const line = JSON.stringify({
          operation, run_id, time: new Date().toISOString(), count,
          duration_ms: Math.round(performance.now() - start), result, snapshot_id,
          grant_type: details?.token?.grant_type, oauth_error: details?.token?.oauth_error,
          tool: details?.tool,
        }) + '\n';
        try {
          const current = lstatSync(file, { throwIfNoEntry: false });
          if (current) privatePath(file, 0o600, false);
          if (current && current.size + Buffer.byteLength(line) > logSize) {
            for (let index = logGenerations - 2; index >= 0; index--) {
              if (lstatSync(path(index), { throwIfNoEntry: false })) {
                privatePath(path(index), 0o600, false);
                renameSync(path(index), path(index + 1));
              }
            }
          }
          const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
          try { appendFileSync(fd, line); } finally { closeSync(fd); }
        } catch {
          process.stderr.write('health-hub: could not write private operational log\n');
        }
      };
    },
  };
}
