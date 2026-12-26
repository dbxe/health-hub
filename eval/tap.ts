import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { Readable } from 'node:stream';

const [archive, trace] = process.argv.slice(2);
if (!archive || !trace) throw new Error('Expected archive and trace paths');
const connection = randomUUID();
const server = spawn(process.execPath, [fileURLToPath(new URL('../src/server.ts', import.meta.url))], {
  env: { HEALTH_HUB_HOME: archive, PATH: process.env.PATH },
  stdio: ['pipe', 'pipe', 'inherit'],
});

const tap = (direction: 'client' | 'server', stream: Readable) => {
  createInterface({ input: stream, crlfDelay: Infinity }).on('line', line => {
    appendFileSync(trace, JSON.stringify({ connection, direction, message: JSON.parse(line) }) + '\n');
  });
};

tap('client', process.stdin);
tap('server', server.stdout);
process.stdin.pipe(server.stdin);
server.stdout.pipe(process.stdout);
server.stdin.on('error', error => {
  if (!('code' in error) || error.code !== 'EPIPE') throw error;
});
server.once('exit', code => {
  process.exitCode = code ?? 1;
  process.stdin.destroy();
});
process.once('SIGTERM', () => server.kill());
