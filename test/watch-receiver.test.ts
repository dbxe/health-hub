import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { on, once } from 'node:events';
import fs, {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync,
  statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { request, type IncomingHttpHeaders, type RequestOptions } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { createConnection, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createWatchReceiver } from '../src/watch-receiver.ts';

const host = '127.0.0.1';
const maxSize = 16 * 1024 * 1024;
const digest = (body: Buffer) => createHash('sha256').update(body).digest('hex');
const mode = (path: string) => statSync(path).mode & 0o7777;

function refusalLog(t: TestContext) {
  const log = t.mock.method(console, 'error', () => {});
  function take(reason: string, status: number | null) {
    const calls = log.mock.calls;
    assert.equal(calls.length, 1, `Expected one ${reason} record`);
    log.mock.resetCalls();
    const [line] = calls[0]?.arguments ?? [];
    assert.equal(typeof line, 'string');
    assert.doesNotMatch(String(line), /[\r\n]/);
    const record = JSON.parse(String(line)) as {
      time: string; method: string | null; path: string | null; status: number | null; reason: string;
      [field: string]: unknown;
    };
    assert.equal(record.reason, reason);
    assert.equal(record.status, status);
    assert.equal(new Date(record.time).toISOString(), record.time);
    return { record, line: String(line) };
  }
  return { take, empty: () => assert.equal(log.mock.callCount(), 0) };
}

async function rawResponse(port: number, text: string): Promise<string> {
  const socket = createConnection({ host, port });
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.write(text);
  await once(socket, 'end');
  return Buffer.concat(chunks).toString();
}

function rawClient(port: number): Socket {
  const socket = createConnection({ host, port });
  // Resets can surface at either endpoint.
  socket.on('error', () => socket.destroy());
  return socket;
}

function reset(socket: Socket): Promise<void> {
  const closed = new Promise<void>(resolve => socket.once('close', resolve));
  socket.resetAndDestroy();
  return closed;
}

function installation(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'health-hub-watch-test-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const auth = join(home, 'auth');
  const keyFile = join(auth, 'watch-hmac');
  const spool = join(home, 'watch-spool');
  const raw = join(spool, 'raw');
  const key = randomBytes(32).toString('hex');
  mkdirSync(auth, { mode: 0o700 });
  writeFileSync(keyFile, `  ${key}\n`, { mode: 0o600 });

  const signed = (body: Buffer, secret: string | Buffer = key) =>
    `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;

  async function listen(timeout?: number) {
    const server = await createWatchReceiver(home, timeout);
    t.after(async () => {
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    });
    server.listen(0, host);
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const { port } = address;

    function start(options: RequestOptions = {}) {
      const outgoing = request({ host, port, method: 'POST', path: '/watch', agent: false, ...options });
      const result = new Promise<{ status?: number; headers: IncomingHttpHeaders; body: Buffer }>((resolve, reject) => {
        outgoing.once('error', reject);
        outgoing.once('response', async incoming => {
          const chunks: Buffer[] = [];
          try {
            for await (const chunk of incoming as AsyncIterable<Buffer>) chunks.push(chunk);
            resolve({ status: incoming.statusCode, headers: incoming.headers, body: Buffer.concat(chunks) });
          } catch (error) {
            reject(error);
          }
        });
      });
      return { outgoing, result };
    }
    function send(body = Buffer.alloc(0), options: RequestOptions = {}) {
      const { outgoing, result } = start({ headers: { 'X-Signature': signed(body), 'Content-Length': body.length }, ...options });
      outgoing.end(body);
      return result;
    }
    return { port, send, start };
  }

  function hh(...args: string[]) {
    const result = spawnSync(process.execPath, ['src/hh.ts', ...args], {
      cwd: new URL('..', import.meta.url), env: { ...process.env, HEALTH_HUB_HOME: home }, encoding: 'utf8',
    });
    if (result.error) throw result.error;
    return result;
  }

  return { home, auth, key, keyFile, spool, raw, signed, listen, hh };
}

async function monitorSync(t: TestContext, path: string, callback: (file: FileHandle, sync: () => Promise<void>) => Promise<void>) {
  const directory = await open(path);
  const prototype = Object.getPrototypeOf(directory) as FileHandle;
  await directory.close();
  const sync = prototype.sync;
  t.mock.method(prototype, 'sync', function (this: FileHandle) {
    return callback(this, () => sync.call(this));
  });
}

test('the production receiver entry point requests the fixed loopback address and port', t => {
  const app = installation(t);
  // Capture the production listen arguments, then bind an ephemeral port so the test can run alongside an installation.
  const preload = `
    import { Server } from 'node:net';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => {
        console.log(JSON.stringify({ requested: args, bound: this.address() }));
        this.close();
      });
      return listen.call(this, 0, '127.0.0.1');
    };
  `;
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'src/watch-receiver.ts',
  ], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, HEALTH_HUB_HOME: app.home },
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, 'Production receiver never started listening');
  const { requested, bound } = JSON.parse(result.stdout) as {
    requested: unknown;
    bound: { address: string; port: number };
  };
  assert.deepEqual(requested, [8788, '127.0.0.1']);
  assert.equal(bound.address, '127.0.0.1');
  assert.ok(bound.port > 0);
});

test('the receiver process survives CONNECT, Upgrade, parser errors and resets during HTTP exchanges', { timeout: 15_000 }, async t => {
  const app = installation(t);
  const preload = `
    import { Server } from 'node:net';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function () {
      this.once('listening', () => process.send(this.address()));
      this.on('connection', socket => {
        const port = socket.remotePort;
        process.send({ state: 'accepted', port });
        socket.once('close', () => process.send({ state: 'closed', port }));
      });
      return listen.call(this, 0, '127.0.0.1', 1);
    };
  `;
  const child = fork('src/watch-receiver.ts', {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, HEALTH_HUB_HOME: app.home },
    execArgv: ['--import', `data:text/javascript,${encodeURIComponent(preload)}`],
    silent: true,
  });
  let stderr = '';
  child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
  const closed = once(child, 'close');
  t.after(async () => {
    const exited = child.exitCode !== null;
    child.kill();
    await closed;
    if (exited && stderr) t.diagnostic(stderr);
  });
  const [address] = await once(child, 'message', { signal: AbortSignal.timeout(5_000) }) as [{ address: string; port: number }];
  assert.equal(address.address, host);
  const { port } = address;
  assert.ok(port > 0 && port !== 8788 && port !== 9443);
  const peerEvents = on(child, 'message', { close: ['exit'], signal: AbortSignal.timeout(10_000) });

  async function waitForPeer(expected: 'accepted' | 'closed', port: number): Promise<void> {
    while (true) {
      const next = await peerEvents.next();
      assert.ok(!next.done, stderr || `Receiver exited before socket ${expected}`);
      const [message]: unknown[] = next.value;
      if (message && typeof message === 'object' && 'state' in message && 'port' in message &&
          message.state === expected && message.port === port) return;
    }
  }

  async function connectPeer() {
    assert.equal(child.exitCode, null, stderr);
    const socket = rawClient(port);
    await once(socket, 'connect');
    const localPort = socket.localPort;
    assert.ok(localPort);
    await waitForPeer('accepted', localPort);
    return { socket, localPort };
  }

  async function resetPeer({ socket, localPort }: Awaited<ReturnType<typeof connectPeer>>): Promise<void> {
    if (!socket.closed) await reset(socket);
    await waitForPeer('closed', localPort);
  }

  async function resetAfterWrite(headers: string): Promise<void> {
    const peer = await connectPeer();
    const { socket } = peer;
    socket.write(headers);
    // A local close can precede the receiver accepting the connection or draining its socket.
    await resetPeer(peer);
  }

  for (let i = 0; i < 200; i++) {
    await resetAfterWrite('CONNECT /watch HTTP/1.1\r\nHost: x\r\n\r\n');
  }
  const upgrade = 'GET /watch HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';
  await resetAfterWrite(upgrade);
  assert.match(await rawResponse(port, upgrade), /^HTTP\/1\.1 405 /);
  const invalid = 'POST /watch HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n';
  await resetAfterWrite(invalid);
  assert.match(await rawResponse(port, invalid), /^HTTP\/1\.1 400 /);

  const body = Buffer.from('a complete synthetic delivery');
  const headers = [
    'POST /watch HTTP/1.1', 'Host: x', `Content-Length: ${body.length}`,
    `X-Signature: ${app.signed(body)}`, 'Expect: 100-continue', '', '',
  ].join('\r\n');

  async function admit() {
    const peer = await connectPeer();
    const { socket } = peer;
    t.after(() => socket.destroy());
    const response = once(socket, 'data');
    socket.write(headers);
    const [chunk] = await response;
    assert.match(String(chunk), /^HTTP\/1\.1 100 /);
    return peer;
  }
  const midBody = await admit();
  midBody.socket.write(body.subarray(0, 1));
  await resetPeer(midBody);

  const responsePeer = await connectPeer();
  const afterResponse = responsePeer.socket;
  t.after(() => afterResponse.destroy());
  const response = once(afterResponse, 'data');
  afterResponse.write(headers.replace('Expect: 100-continue\r\n', ''));
  afterResponse.write(body);
  const [chunk] = await response;
  assert.match(String(chunk), /^HTTP\/1\.1 204 /);
  await resetPeer(responsePeer);

  const first = await admit();
  const second = await admit();
  for (const { socket } of [first, second]) {
    const response = once(socket, 'data');
    socket.write(body);
    const [chunk] = await response;
    assert.match(String(chunk), /^HTTP\/1\.1 204 /);
  }
  assert.equal(child.exitCode, null, stderr);
  assert.deepEqual(readdirSync(app.raw), [digest(body)]);
});

test('signed ping and opaque malformed bytes receive empty 204s and are spooled verbatim without a database', async t => {
  const app = installation(t);
  const { send } = await app.listen();
  const ping = Buffer.from('{"type":"ping"}');
  const opaque = Buffer.from([0x7b, 0xff, 0x00, 0x0a]);
  for (const body of [ping, opaque]) {
    const result = await send(body, { headers: {
      'x-SIgNaTuRE': app.signed(body), 'Content-Encoding': 'gzip', 'Content-Length': body.length,
    } });
    assert.equal(result.status, 204);
    assert.equal(result.body.length, 0);
    assert.deepEqual(readFileSync(join(app.raw, digest(body))), body);
  }
  assert.deepEqual(readdirSync(app.raw).sort(), [digest(ping), digest(opaque)].sort());
  assert.deepEqual(readdirSync(app.home).sort(), ['auth', 'watch-spool']);
  assert.deepEqual([app.home, app.auth, app.spool, app.raw].map(mode), [0o700, 0o700, 0o700, 0o700]);
  assert.deepEqual([app.keyFile, join(app.raw, digest(ping)), join(app.raw, digest(opaque))].map(mode), [0o600, 0o600, 0o600]);
});

test('404 requires an exact target and 405 includes Allow: POST', async t => {
  const app = installation(t);
  const { port, send } = await app.listen();
  const log = refusalLog(t);
  for (const path of ['/', '/watch/', '/watch?ping', '/%77atch']) {
    assert.equal((await send(undefined, { path })).status, 404, path);
    const { record } = log.take('path_not_found', 404);
    assert.equal(record.method, 'POST');
    assert.equal(record.path, path.split('?')[0]);
  }
  const result = await send(undefined, { method: 'GET' });
  assert.equal(result.status, 405);
  assert.equal(result.headers.allow, 'POST');
  assert.equal(log.take('method_not_allowed', 405).record.method, 'GET');
  const tunnel = await rawResponse(port, 'CONNECT /watch HTTP/1.1\r\nHost: localhost\r\n\r\n');
  assert.match(tunnel, /^HTTP\/1\.1 405 .*\r\n(?:[^\r\n]+\r\n)*Allow: POST\r\n/);
  assert.equal(log.take('method_not_allowed', 405).record.method, 'CONNECT');
  assert.match(await rawResponse(port, 'CONNECT localhost:8788 HTTP/1.1\r\nHost: localhost\r\n\r\n'), /^HTTP\/1\.1 404 /);
  assert.equal(log.take('path_not_found', 404).record.path, null);
  assert.deepEqual(readdirSync(app.raw), []);
});

test('missing, duplicate, malformed and wrong signatures return 401 without creating spool entries', async t => {
  const app = installation(t);
  const { send, start } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('malformed');
  const valid = app.signed(body);
  const duplicates = ['Host', host, 'Content-Length', String(body.length), 'X-Signature', valid, 'x-signature', valid];
  assert.equal((await send(body, { headers: duplicates })).status, 401);
  log.take('signature_duplicate', 401);
  for (const [signature, reason] of [
    [undefined, 'signature_missing'],
    ['', 'signature_malformed'],
    [valid.toUpperCase(), 'signature_malformed'],
    [valid.slice(0, -1), 'signature_malformed'],
    [`${valid}, ${valid}`, 'signature_malformed'],
    [app.signed(Buffer.from('another body')), 'signature_mismatch'],
    [app.signed(body, Buffer.from(app.key, 'hex')), 'signature_mismatch'],
  ] as const) {
    const headers = signature === undefined ? {} : { 'X-Signature': signature };
    assert.equal((await send(body, { headers: { ...headers, 'Content-Length': body.length } })).status, 401);
    log.take(reason, 401);
  }
  const incomplete = start({ headers: { 'Content-Length': 1 } });
  incomplete.outgoing.flushHeaders();
  assert.equal((await incomplete.result).status, 401);
  log.take('signature_missing', 401);
  incomplete.outgoing.destroy();
  assert.deepEqual(readdirSync(app.raw), []);
});

test('signature refusal logs expose only shape or allowlisted metadata and leave accepted deliveries unlogged', async t => {
  const app = installation(t);
  const { send } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('synthetic-private-body-sentinel');
  const malformed = `sha256=${'A'.repeat(64)}\xa0`;
  assert.equal((await send(body, { headers: { 'X-Signature': malformed } })).status, 401);
  const shape = log.take('signature_malformed', 401);
  assert.deepEqual(shape.record.signatureShape, {
    length: malformed.length, startsWithSha256: true, hasUppercaseHex: true, hasSurroundingWhitespace: true,
  });
  assert.ok(!shape.line.includes('A'.repeat(64)));

  const wrong = app.signed(Buffer.from('different bytes'));
  for (const framing of [{ 'Content-Length': body.length }, { 'Transfer-Encoding': 'chunked' }]) {
    const chunked = framing['Transfer-Encoding'] === 'chunked';
    const headers = {
      'Content-Type': chunked ? `application/json; note=${app.key}` : 'application/json; charset=utf-8',
      'Content-Encoding': 'gzip',
      'X-Signature': wrong,
      'X-Private': 'other-header-value-sentinel',
      ...framing,
    };
    assert.equal((await send(body, { headers })).status, 401);
    const { record, line } = log.take('signature_mismatch', 401);
    assert.equal(record.method, 'POST');
    assert.equal(record.path, '/watch');
    assert.equal(record.bodyBytes, body.length);
    assert.deepEqual(record.headers, {
      'content-type': chunked ? 'application/json; note=[redacted]' : 'application/json; charset=utf-8',
      'content-encoding': 'gzip',
      'transfer-encoding': framing['Transfer-Encoding'] ?? null,
      'content-length': 'Content-Length' in framing ? String(body.length) : null,
    });
    assert.ok(Array.isArray(record.headerNames));
    for (const name of Object.keys(headers)) assert.ok(record.headerNames.includes(name));
    assert.equal(record.headerNamesTruncated, undefined);
    for (const privateValue of [body.toString(), wrong.slice(7), app.signed(body).slice(7), app.key, headers['X-Private']]) {
      assert.ok(!line.includes(privateValue));
    }
  }
  assert.equal((await send(body)).status, 204);
  assert.equal((await send(body)).status, 204);
  log.empty();
});

test('refusal logs cap the header-name count and encoded byte length', async t => {
  const app = installation(t);
  const { send } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('synthetic test body');
  const base = { 'X-Signature': app.signed(Buffer.from('other bytes')), 'Content-Length': body.length };
  assert.equal((await send(body, { headers: {
    ...base, ...Object.fromEntries(Array.from({ length: 90 }, (_, index) => [`X-${index}`, 'v'])),
  } })).status, 401);
  const byCount = log.take('signature_mismatch', 401).record;
  assert.ok(Array.isArray(byCount.headerNames));
  assert.equal(byCount.headerNames.length, 32);
  assert.equal(byCount.headerNamesTruncated, true);

  assert.equal((await send(body, { headers: {
    ...base,
    'Content-Type': 'application/json; x=' + 'ÿ'.repeat(2_000),
    'Content-Encoding': 'ÿ'.repeat(2_000),
    'X-Small': 'v',
    ['X-' + 'z'.repeat(1_000)]: 'v',
  } })).status, 401);
  const byBytes = log.take('signature_mismatch', 401);
  assert.ok(Array.isArray(byBytes.record.headerNames));
  assert.ok(byBytes.record.headerNames.includes('X-Small'));
  assert.ok(Buffer.byteLength(JSON.stringify(byBytes.record.headerNames)) <= 512);
  assert.equal(byBytes.record.headerNamesTruncated, true);
  assert.deepEqual(byBytes.record.headers, {
    'content-type': '[truncated]',
    'content-encoding': '[truncated]',
    'transfer-encoding': null,
    'content-length': String(body.length),
  });
  assert.ok(Buffer.byteLength(byBytes.line + '\n') <= 2048);

  assert.equal((await send(body, { path: '/' + 'z'.repeat(4_000) })).status, 404);
  const byPath = log.take('path_not_found', 404);
  assert.equal(byPath.record.path, '[truncated]');
  assert.ok(Buffer.byteLength(byPath.line + '\n') <= 2048);
});

test('HTTP framing errors, unsupported expectations and ignored pipelining log their refusals', { timeout: 5_000 }, async t => {
  const app = installation(t);
  const { port, send } = await app.listen();
  const log = refusalLog(t);
  assert.match(await rawResponse(port, 'POST /watch HTTP/1.1\r\nHost: x\r\nContent-Length: 1\r\nContent-Length: 2\r\n\r\n'), /^HTTP\/1\.1 400 /);
  assert.equal(log.take('invalid_http', 400).record.method, null);
  assert.match(await rawResponse(port, `GET /watch HTTP/1.1\r\nHost: x\r\nX-Large: ${'a'.repeat(20_000)}\r\n\r\n`), /^HTTP\/1\.1 431 /);
  log.take('headers_too_large', 431);
  const body = Buffer.from('a');
  const signed = `POST /watch HTTP/1.1\r\nHost: x\r\nX-Signature: ${app.signed(body)}\r\n`;
  assert.match(await rawResponse(port,
    `${signed}Transfer-Encoding: chunked\r\n\r\n1;test=${'a'.repeat(20_000)}\r\na\r\n0\r\n\r\n`), /^HTTP\/1\.1 413 /);
  log.take('chunk_extensions_too_large', 413);
  assert.equal((await send(body, { headers: { Expect: 'unsupported' } })).status, 417);
  log.take('expectation_unsupported', 417);
  assert.match(await rawResponse(port,
    `${signed}Content-Length: 1\r\n\r\naGET /watch?private-sentinel HTTP/1.1\r\nHost: x\r\n\r\n`), /^HTTP\/1\.1 204 /);
  const ignored = log.take('connection_already_used', null);
  assert.equal(ignored.record.path, '/watch');
  assert.ok(!ignored.line.includes('private-sentinel'));
});

test('the key is reread after rotation and unsafe, invalid and missing keys return 503', async t => {
  const app = installation(t);
  const { send } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('retained only with the rotated key');
  const rotated = randomBytes(32).toString('hex');
  writeFileSync(app.keyFile, rotated);
  assert.equal((await send(body)).status, 401);
  log.take('signature_mismatch', 401);
  function keyFailure(errorCode: string, keyPath = 'auth/watch-hmac', requiredMode = '0600') {
    const { record, line } = log.take('key_unavailable', 503);
    assert.deepEqual(record.errorCodes, [errorCode]);
    assert.equal(record.keyPath, keyPath);
    assert.equal(record.requiredMode, requiredMode);
    assert.ok(!line.includes(app.home) && !line.includes(rotated));
  }
  chmodSync(app.auth, 0o755);
  assert.equal((await send(body)).status, 503);
  keyFailure('PRIVATE_PATH_MODE', 'auth', '0700');
  chmodSync(app.auth, 0o700);
  for (const permissions of [0o640, 0o400]) {
    chmodSync(app.keyFile, permissions);
    assert.equal((await send(body)).status, 503);
    keyFailure('PRIVATE_PATH_MODE');
  }
  chmodSync(app.keyFile, 0o600);
  const fstat = fs.fstatSync;
  const stat = t.mock.method(fs, 'fstatSync', (fd: number) => Object.assign(fstat(fd), { uid: -1 }));
  syncBuiltinESMExports();
  try {
    assert.equal((await send(body)).status, 503);
    keyFailure('PRIVATE_PATH_OWNER');
  } finally {
    stat.mock.restore();
    syncBuiltinESMExports();
  }
  writeFileSync(app.keyFile, 'bad key');
  assert.equal((await send(body)).status, 503);
  keyFailure('WATCH_KEY_FORMAT');
  unlinkSync(app.keyFile);
  assert.equal((await send(body)).status, 503);
  keyFailure('ENOENT');
  mkdirSync(app.keyFile, { mode: 0o700 });
  assert.equal((await send(body)).status, 503);
  keyFailure('PRIVATE_PATH_TYPE');
  rmSync(app.keyFile, { recursive: true });
  const replacement = join(app.auth, 'replacement');
  writeFileSync(replacement, rotated, { mode: 0o600 });
  symlinkSync(replacement, app.keyFile);
  assert.equal((await send(body)).status, 503);
  keyFailure('ELOOP');
  assert.deepEqual(readdirSync(app.raw), []);
  unlinkSync(app.keyFile);
  renameSync(replacement, app.keyFile);
  assert.equal((await send(body, { headers: { 'X-Signature': app.signed(body, rotated) } })).status, 204);
  log.empty();
  assert.deepEqual(readdirSync(app.raw), [digest(body)]);
});

test('a third in-flight delivery receives 429 and a disconnected client frees its slot', { timeout: 5_000 }, async t => {
  const app = installation(t);
  const { start, send } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('busy');
  async function hold() {
    const pending = start({ headers: { 'X-Signature': app.signed(body), 'Content-Length': body.length, Expect: '100-continue' } });
    const ready = once(pending.outgoing, 'continue');
    pending.outgoing.flushHeaders();
    await ready;
    return pending;
  }
  const first = await hold();
  const second = await hold();
  assert.equal((await send(body)).status, 429);
  log.take('receiver_busy', 429);
  assert.ok(first.outgoing.socket);
  first.outgoing.socket.resetAndDestroy();
  await assert.rejects(first.result, { code: 'ECONNRESET' });
  second.outgoing.end(body);
  assert.equal((await second.result).status, 204);
  const next = await hold();
  const other = await hold();
  next.outgoing.end(body);
  other.outgoing.end(body);
  assert.equal((await next.result).status, 204);
  assert.equal((await other.result).status, 204);
  log.take('client_disconnected', null);
  assert.deepEqual(readdirSync(app.raw), [digest(body)]);
});

test('incomplete headers and incomplete bodies receive 408 and leave the spool empty', { timeout: 5_000 }, async t => {
  const app = installation(t);
  const { port, start, send } = await app.listen(250);
  const log = refusalLog(t);
  assert.match(await rawResponse(port, 'POST /watch HTTP/1.1\r\nHost: '), /^HTTP\/1\.1 408 /);
  assert.equal(log.take('receive_timeout', 408).record.path, null);

  const body = Buffer.from('unfinished');
  const incomplete = start({ headers: { 'X-Signature': app.signed(body), 'Content-Length': body.length } });
  incomplete.outgoing.write(body.subarray(0, 1));
  assert.equal((await incomplete.result).status, 408);
  assert.equal(log.take('receive_timeout', 408).record.path, '/watch');
  incomplete.outgoing.destroy();
  assert.deepEqual(readdirSync(app.raw), []);
  const held = start({ headers: { 'X-Signature': app.signed(body), 'Content-Length': body.length, Expect: '100-continue' } });
  const ready = once(held.outgoing, 'continue');
  held.outgoing.flushHeaders();
  await ready;
  try {
    assert.equal((await send(body)).status, 204);
  } finally {
    held.outgoing.end(body);
    await held.result;
  }
});

test('413 rejects oversized declared and chunked bodies and accepts the exact 16 MiB limit', { timeout: 10_000 }, async t => {
  const app = installation(t);
  const { start } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.alloc(maxSize, 42);
  const signature = app.signed(body);
  const declared = start({ headers: { 'X-Signature': signature, 'Content-Length': maxSize + 1, Expect: '100-continue' } });
  declared.outgoing.flushHeaders();
  assert.equal((await declared.result).status, 413);
  log.take('body_too_large', 413);
  declared.outgoing.destroy();

  const heldBody = Buffer.from('held during the oversize delivery');
  const held = start({ headers: { 'X-Signature': app.signed(heldBody), 'Content-Length': heldBody.length, Expect: '100-continue' } });
  const ready = once(held.outgoing, 'continue');
  held.outgoing.flushHeaders();
  await ready;

  const oversized = start({ headers: { 'X-Signature': signature, 'Transfer-Encoding': 'chunked' } });
  oversized.outgoing.write(body);
  oversized.outgoing.end('!');
  assert.equal((await oversized.result).status, 413);
  log.take('body_too_large', 413);
  assert.deepEqual(readdirSync(app.raw), []);

  try {
    const atLimit = start({ headers: { 'X-Signature': signature, 'Transfer-Encoding': 'chunked' } });
    atLimit.outgoing.write(body.subarray(0, 1));
    atLimit.outgoing.end(body.subarray(1));
    assert.equal((await atLimit.result).status, 204);
    assert.deepEqual(readFileSync(join(app.raw, digest(body))), body);
  } finally {
    held.outgoing.end(heldBody);
    await held.result;
  }
});

test('file sync precedes publication and directory sync gates 204, even on retry after a lost response', { timeout: 5_000 }, async t => {
  const app = installation(t);
  const { start, send } = await app.listen();
  const body = Buffer.from('durable before ACK');
  const final = join(app.raw, digest(body));
  const fileSync = Promise.withResolvers<void>();
  const releaseFile = Promise.withResolvers<void>();
  const directorySync = Promise.withResolvers<void>();
  const releaseDirectory = Promise.withResolvers<void>();
  let directorySyncs = 0;
  await monitorSync(t, app.raw, async (file, sync) => {
    if ((await file.stat()).isFile()) {
      fileSync.resolve();
      await releaseFile.promise;
    } else {
      directorySyncs++;
      directorySync.resolve();
      await releaseDirectory.promise;
    }
    await sync();
  });

  const first = start({ headers: { 'X-Signature': app.signed(body), 'Content-Length': body.length } });
  let acknowledged = false;
  first.outgoing.on('response', () => { acknowledged = true; });
  first.outgoing.end(body);
  try {
    await fileSync.promise;
    assert.equal(acknowledged, false);
    assert.equal(existsSync(final), false);
    const names = readdirSync(app.raw);
    assert.equal(names.length, 1);
    assert.match(names.join(), /^\.tmp-/);
    assert.equal(mode(join(app.raw, names.join())), 0o600);
    releaseFile.resolve();

    await directorySync.promise;
    assert.equal(acknowledged, false);
    assert.deepEqual(readdirSync(app.raw), [digest(body)]);
    assert.deepEqual(readFileSync(final), body);
    const original = statSync(final);
    first.outgoing.destroy();
    await assert.rejects(first.result, { code: 'ECONNRESET' });
    releaseDirectory.resolve();
    assert.equal((await send(body)).status, 204);
    assert.equal(directorySyncs, 2);
    assert.equal(statSync(final).ino, original.ino);
    assert.equal(statSync(final).mtimeMs, original.mtimeMs);
    assert.deepEqual(readdirSync(app.raw), [digest(body)]);
  } finally {
    releaseFile.resolve();
    releaseDirectory.resolve();
  }
});

test('a read-only spool or failed sync returns 503, makes no partial final, and supports retry', { timeout: 5_000 }, async t => {
  const app = installation(t);
  const { send } = await app.listen();
  const log = refusalLog(t);
  const body = Buffer.from('retry after storage trouble');
  if (process.getuid?.() !== 0) {
    chmodSync(app.raw, 0o500);
    try {
      assert.equal((await send(body)).status, 503);
      assert.deepEqual(log.take('storage_error', 503).record.errorCodes, ['EACCES']);
      assert.deepEqual(readdirSync(app.raw), []);
    } finally {
      chmodSync(app.raw, 0o700);
    }
  }

  let failFile = true;
  let failDirectory = true;
  const noSpace = Object.assign(new Error('No space left on device'), { code: 'ENOSPC' });
  const syncError = Object.assign(new Error('Directory sync failed'), { code: 'EIO' });
  await monitorSync(t, app.raw, async (file, sync) => {
    if ((await file.stat()).isFile()) {
      if (failFile) throw noSpace;
    } else if (failDirectory) throw syncError;
    await sync();
  });
  assert.equal((await send(body)).status, 503);
  assert.deepEqual(log.take('storage_error', 503).record.errorCodes, ['ENOSPC']);
  assert.deepEqual(readdirSync(app.raw), []);
  failFile = false;
  assert.equal((await send(body)).status, 503);
  assert.deepEqual(log.take('storage_error', 503).record.errorCodes, ['EIO']);
  assert.deepEqual(readdirSync(app.raw), [digest(body)]);
  assert.deepEqual(readFileSync(join(app.raw, digest(body))), body);
  failDirectory = false;
  assert.equal((await send(body)).status, 204);
  assert.deepEqual(readdirSync(app.raw), [digest(body)]);
});

test('receiver startup checks key and spool permissions and removes only orphan temps', async t => {
  const app = installation(t);
  chmodSync(app.auth, 0o755);
  await assert.rejects(createWatchReceiver(app.home), /Permissions on .*auth .*0700/);
  chmodSync(app.auth, 0o700);
  chmodSync(app.keyFile, 0o640);
  await assert.rejects(createWatchReceiver(app.home), /Permissions on .*watch-hmac .*0600/);
  chmodSync(app.keyFile, 0o600);
  mkdirSync(app.spool, { mode: 0o700 });
  mkdirSync(app.raw, { mode: 0o755 });
  await assert.rejects(createWatchReceiver(app.home), /Permissions on .*raw .*0700/);
  chmodSync(app.raw, 0o700);
  const body = Buffer.from('previous receipt');
  const final = join(app.raw, digest(body));
  writeFileSync(final, body, { mode: 0o644 });
  await assert.rejects(createWatchReceiver(app.home), /Permissions on .*raw\/.*0600/);
  chmodSync(final, 0o600);
  writeFileSync(join(app.raw, '.tmp-orphan'), 'partial', { mode: 0o600 });
  writeFileSync(join(app.raw, 'unrelated'), '');
  await app.listen();
  assert.deepEqual(readdirSync(app.raw).sort(), [digest(body), 'unrelated'].sort());
  assert.deepEqual(readFileSync(final), body);
});

test('receiver startup permission errors name the path and exact mode for direct repair', t => {
  const app = installation(t);
  const neverListen = 'import { Server } from "node:net"; Server.prototype.listen = () => { throw new Error("Unexpected listen"); };';
  mkdirSync(app.spool, { mode: 0o700 });
  mkdirSync(app.raw, { mode: 0o700 });
  const final = join(app.raw, digest(Buffer.from('previous body')));
  writeFileSync(final, 'previous body', { mode: 0o600 });
  for (const [path, mode] of [
    [app.home, 0o700], [app.auth, 0o700], [app.keyFile, 0o600], [app.spool, 0o700], [app.raw, 0o700], [final, 0o600],
  ] as const) {
    const badModes = mode === 0o700 ? [0o755, 0o500] : [0o644, 0o400];
    for (const badMode of badModes) {
      chmodSync(path, badMode);
      const result = spawnSync(process.execPath, [
        '--import', `data:text/javascript,${encodeURIComponent(neverListen)}`, 'src/watch-receiver.ts',
      ], {
        cwd: new URL('..', import.meta.url), env: { ...process.env, HEALTH_HUB_HOME: app.home }, encoding: 'utf8', timeout: 5_000,
      });
      if (result.error) throw result.error;
      assert.equal(result.status, 1, result.stderr);
      assert.ok(result.stderr.includes(`Permissions on ${path} must be 0${mode.toString(8)}.`), result.stderr);
      assert.doesNotMatch(result.stderr, /hh doctor/);
    }
    chmodSync(path, mode);
  }
});

test('receiver startup reports unusable paths and unreadable keys in one line', t => {
  const app = installation(t);
  const neverListen = 'import { Server } from "node:net"; Server.prototype.listen = () => { throw new Error("Unexpected listen"); };';
  function refuse(home: string, path: string, requiredMode: string, reason?: RegExp) {
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(neverListen)}`, 'src/watch-receiver.ts',
    ], {
      cwd: new URL('..', import.meta.url), env: { ...process.env, HEALTH_HUB_HOME: home }, encoding: 'utf8', timeout: 5_000,
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 1, result.stderr);
    const message = result.stderr.trim();
    assert.doesNotMatch(message, /[\r\n]/);
    assert.ok(message.includes(path), message);
    assert.ok(message.includes(requiredMode), message);
    if (reason) assert.match(message, reason);
  }
  const missing = join(app.home, 'missing-home');
  refuse(missing, missing, '0700');
  chmodSync(app.keyFile, 0o000);
  refuse(app.home, app.keyFile, '0600', process.getuid?.() === 0 ? /Permissions on/ : /Cannot read watch HMAC key/);
  chmodSync(app.keyFile, 0o600);
  for (const path of [app.spool, app.raw]) {
    writeFileSync(path, 'synthetic file in place of a directory');
    refuse(app.home, path, '0700');
    unlinkSync(path);
    mkdirSync(path, { mode: 0o700 });
  }
  const final = join(app.raw, digest(Buffer.from('synthetic digest directory')));
  mkdirSync(final, { mode: 0o700 });
  refuse(app.home, final, '0600', /regular file/);
});

test('hh doctor skips watch auth and key checks when the spool is absent', t => {
  const app = installation(t);
  const initialized = app.hh('init', '--time-zone', 'UTC');
  assert.equal(initialized.status, 0, initialized.stderr);
  chmodSync(app.keyFile, 0o400);
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const result = app.hh(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'Database checks passed');
    assert.equal(result.stderr, '');
    assert.equal(mode(app.keyFile), 0o400);
  }
  chmodSync(app.auth, 0o755);
  for (const args of [['doctor'], ['doctor', '--fix']]) {
    const result = app.hh(...args);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), 'Database checks passed');
    assert.equal(result.stderr, '');
    assert.equal(mode(app.auth), 0o755);
  }
});

test('hh doctor reports count and newest final mtime, ignores temps, and repairs watch permissions', async t => {
  const app = installation(t);
  const initialized = app.hh('init', '--time-zone', 'UTC');
  assert.equal(initialized.status, 0, initialized.stderr);
  const { send } = await app.listen();
  const empty = app.hh('doctor');
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /Watch spool: 0 final file\(s\), newest modification time: none/);

  const ping = Buffer.from('{"type":"ping"}');
  const second = Buffer.from('another delivery');
  assert.equal((await send(ping)).status, 204);
  assert.equal((await send(second)).status, 204);
  const firstFile = join(app.raw, digest(ping));
  const secondFile = join(app.raw, digest(second));
  const oldTime = new Date('2000-01-01T12:00:00Z');
  const newTime = new Date('2001-01-01T12:00:00Z');
  utimesSync(firstFile, oldTime, oldTime);
  utimesSync(secondFile, newTime, newTime);
  writeFileSync(join(app.raw, '.tmp-current'), '', { mode: 0o600 });
  writeFileSync(join(app.raw, 'unrelated'), '');
  assert.equal((await send(ping)).status, 204);
  const checked = app.hh('doctor');
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /Watch spool: 2 final file\(s\), newest modification time: 2001-01-01T12:00:00\.000Z/);

  chmodSync(app.keyFile, 0o644);
  chmodSync(app.raw, 0o755);
  chmodSync(secondFile, 0o644);
  const unsafe = app.hh('doctor');
  assert.equal(unsafe.status, 1);
  assert.match(unsafe.stderr, /Permissions on .*watch-hmac.*hh doctor --fix/);
  assert.equal(unsafe.stdout, '');
  const repaired = app.hh('doctor', '--fix');
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.deepEqual([app.keyFile, app.raw, secondFile].map(mode), [0o600, 0o700, 0o600]);
});
