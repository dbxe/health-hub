import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer, STATUS_CODES, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { dataHome } from './private-storage.ts';
import { prepareWatchSpool, readWatchKey, storeWatchBody, WatchKeyError, watchPaths } from './watch-spool.ts';

const maxBodyBytes = 16 * 1024 * 1024;
const maxInFlight = 2;
const maxLogFieldBytes = 256;
const maxHeaderNames = 32;
const maxHeaderNamesBytes = 512;

const refusalStatus = {
  invalid_http: 400,
  signature_missing: 401,
  signature_duplicate: 401,
  signature_malformed: 401,
  signature_mismatch: 401,
  path_not_found: 404,
  method_not_allowed: 405,
  receive_timeout: 408,
  body_too_large: 413,
  chunk_extensions_too_large: 413,
  expectation_unsupported: 417,
  receiver_busy: 429,
  headers_too_large: 431,
  key_unavailable: 503,
  storage_error: 503,
  client_disconnected: null,
  connection_already_used: null,
} as const;
type Refusal = keyof typeof refusalStatus;
type SignatureProblem = 'signature_missing' | 'signature_duplicate' | 'signature_malformed';
type SignatureShape = {
  length: number;
  startsWithSha256: boolean;
  hasUppercaseHex: boolean;
  hasSurroundingWhitespace: boolean;
};
type MismatchDetails = {
  bodyBytes: number;
  headers: Record<'content-type' | 'content-encoding' | 'transfer-encoding' | 'content-length', string | null>;
  headerNames: string[];
  headerNamesTruncated?: true;
};
type ErrorDetails = { errorCodes: string[]; keyPath?: string; requiredMode?: string };
type RefusalDetails = { signatureShape: SignatureShape } | MismatchDetails | ErrorDetails;

function signature(rawHeaders: string[]): { digest: Buffer } | { reason: SignatureProblem; details?: RefusalDetails } {
  let value: string | undefined;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i]?.toLowerCase() !== 'x-signature') continue;
    if (value !== undefined) return { reason: 'signature_duplicate' };
    value = rawHeaders[i + 1];
  }
  if (value === undefined) return { reason: 'signature_missing' };
  if (/^sha256=[0-9a-f]{64}$/.test(value)) return { digest: Buffer.from(value.slice(7), 'hex') };
  return {
    reason: 'signature_malformed',
    details: {
      signatureShape: {
        length: value.length,
        startsWithSha256: value.startsWith('sha256='),
        hasUppercaseHex: /[A-F]/.test(value.trim().replace(/^sha256=/i, '')),
        hasSurroundingWhitespace: value !== value.trim(),
      },
    },
  };
}

function safeMetadata(value: string): string {
  // Request paths and the allowed headers can still carry credential-shaped text.
  return value.replace(/[?#].*$/s, '').replace(/sha256=[^\s,;]*|[0-9a-f]{64}/gi, '[redacted]');
}

function boundedMetadata(value: string | undefined): string | null {
  if (!value) return null;
  const safe = safeMetadata(value);
  return Buffer.byteLength(JSON.stringify(safe)) > maxLogFieldBytes ? '[truncated]' : safe || null;
}

function loggedHeaderNames(rawHeaders: string[]): Pick<MismatchDetails, 'headerNames' | 'headerNamesTruncated'> {
  const headerNames: string[] = [];
  let bytes = 2; // Array brackets.
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = safeMetadata(rawHeaders[i] ?? '');
    const nextBytes = bytes + Buffer.byteLength(JSON.stringify(name)) + (headerNames.length > 0 ? 1 : 0);
    if (headerNames.length === maxHeaderNames || nextBytes > maxHeaderNamesBytes) {
      return { headerNames, headerNamesTruncated: true };
    }
    headerNames.push(name);
    bytes = nextBytes;
  }
  return { headerNames };
}

function mismatchDetails(request: IncomingMessage, bodyBytes: number): MismatchDetails {
  const { headers } = request;
  return {
    bodyBytes,
    headers: {
      'content-type': boundedMetadata(headers['content-type']),
      'content-encoding': boundedMetadata(headers['content-encoding']),
      'transfer-encoding': boundedMetadata(headers['transfer-encoding']),
      'content-length': boundedMetadata(headers['content-length']),
    },
    ...loggedHeaderNames(request.rawHeaders),
  };
}

function errorCode(error: unknown): string | undefined {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)) return code;
}

function errorDetails(error: unknown): ErrorDetails {
  // A filesystem error message can contain the digest-named destination path.
  const errors: unknown[] = error instanceof AggregateError ? error.errors : [error];
  return { errorCodes: errors.map(errorCode).filter(code => code !== undefined) };
}

function logRefusal(
  request: IncomingMessage | undefined, reason: Refusal, status: number | null, details?: RefusalDetails,
): void {
  const target = request?.url;
  const path = target?.startsWith('/') && !target.startsWith('//') ? boundedMetadata(target) : target === '*' ? '*' : null;
  console.error(JSON.stringify({ time: new Date().toISOString(), method: request?.method ?? null, path, status, reason, ...details }));
}

type Reception = {
  timer: NodeJS.Timeout;
  started: boolean;
  finished: boolean;
  request?: IncomingMessage;
  expire: () => void;
};

function closeWithRefusal(socket: Duplex, reception: Reception, reason: Refusal, extraHeaders = ''): void {
  clearTimeout(reception.timer);
  reception.finished = true;
  const status = socket.writable ? refusalStatus[reason] : null;
  logRefusal(reception.request, reason, status);
  if (status === null) {
    socket.destroy();
    return;
  }
  socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\nContent-Length: 0\r\n${extraHeaders}\r\n`, () => socket.destroy());
}

export async function createWatchReceiver(home: string, receiveTimeoutMs = 30_000) {
  const paths = watchPaths(dataHome(home));
  await prepareWatchSpool(paths);
  let inFlight = 0;
  const receptions = new WeakMap<Duplex, Reception>();
  const server = createServer({ headersTimeout: 0, requestTimeout: 0 }, receive);
  server.on('checkContinue', receive);
  server.on('checkExpectation', receive);
  server.on('connect', (request, socket) => {
    const reception = startReception(request);
    if (!reception) return socket.destroy();
    if (request.url === '/watch') closeWithRefusal(socket, reception, 'method_not_allowed', 'Allow: POST\r\n');
    else closeWithRefusal(socket, reception, 'path_not_found');
  });
  server.on('clientError', (error, socket) => {
    const reception = receptions.get(socket);
    if (!reception || reception.finished) return socket.destroy();
    const code = errorCode(error);
    switch (code) {
      case 'HPE_HEADER_OVERFLOW': return closeWithRefusal(socket, reception, 'headers_too_large');
      case 'HPE_CHUNK_EXTENSIONS_OVERFLOW': return closeWithRefusal(socket, reception, 'chunk_extensions_too_large');
      case 'ERR_HTTP_REQUEST_TIMEOUT': return closeWithRefusal(socket, reception, 'receive_timeout');
    }
    if (code?.startsWith('HPE_')) return closeWithRefusal(socket, reception, 'invalid_http');
    // A connection can fail before Node has parsed any request.
    socket.destroy();
  });
  server.on('connection', socket => {
    // Node removes its HTTP error listener when it hands off a CONNECT socket.
    socket.on('error', () => socket.destroy());
    const reception: Reception = {
      started: false,
      finished: false,
      expire: () => {
        reception.started = true;
        closeWithRefusal(socket, reception, 'receive_timeout');
      },
      timer: setTimeout(() => reception.expire(), receiveTimeoutMs),
    };
    receptions.set(socket, reception);
    socket.once('close', () => clearTimeout(reception.timer));
  });
  return server;

  function startReception(request: IncomingMessage): Reception | undefined {
    request.on('error', () => request.socket.destroy());
    const reception = receptions.get(request.socket);
    // A single request per connection gives headers and body one shared deadline.
    if (!reception) return;
    if (reception.started) {
      if (reception.request) logRefusal(request, 'connection_already_used', null);
      return;
    }
    if (reception.finished) return;
    reception.started = true;
    reception.request = request;
    return reception;
  }

  function receive(request: IncomingMessage, response: ServerResponse): void {
    response.on('error', () => request.socket.destroy());
    const reception = startReception(request);
    if (!reception) return;
    const { timer } = reception;
    response.shouldKeepAlive = false;
    const reply = (reason?: Refusal, details?: RefusalDetails): void => {
      clearTimeout(timer);
      if (reception.finished) return;
      const writable = !response.destroyed && request.socket.writable;
      const status = reason ? refusalStatus[reason] : 204;
      reception.finished = true;
      if (reason) logRefusal(request, reason, writable ? status : null, details);
      if (writable && status !== null) response.writeHead(status).end();
    };

    if (request.url !== '/watch') return reply('path_not_found');
    if (request.method !== 'POST') {
      response.setHeader('Allow', 'POST');
      return reply('method_not_allowed');
    }
    if (inFlight >= maxInFlight) return reply('receiver_busy');
    const expectation = request.headers.expect?.toLowerCase();
    if (expectation && expectation !== '100-continue') return reply('expectation_unsupported');
    let key: string;
    try {
      key = readWatchKey(paths);
    } catch (error) {
      if (error instanceof WatchKeyError) {
        return reply('key_unavailable', {
          errorCodes: [errorCode(error.cause) ?? 'WATCH_KEY_CHECK_FAILED'],
          keyPath: error.keyPath,
          requiredMode: error.requiredMode,
        });
      }
      return reply('key_unavailable', { errorCodes: ['WATCH_KEY_CHECK_FAILED'] });
    }
    const expected = signature(request.rawHeaders);
    if ('reason' in expected) return reply(expected.reason, expected.details);
    if (Number(request.headers['content-length']) > maxBodyBytes) return reply('body_too_large');

    inFlight++;
    let receiving = true;
    function stopReading(): boolean {
      if (!receiving) return false;
      receiving = false;
      clearTimeout(timer);
      return true;
    }
    function reject(reason: Refusal): void {
      if (!stopReading()) return;
      inFlight--;
      reply(reason);
    }
    reception.expire = () => reject('receive_timeout');
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      if (!receiving) return;
      size += chunk.length;
      if (size > maxBodyBytes) return reject('body_too_large');
      chunks.push(chunk);
    });
    function abortReading(): void {
      if (stopReading()) {
        inFlight--;
        reply('client_disconnected');
      }
    }
    request.once('close', abortReading);
    request.socket.once('close', abortReading);
    request.once('end', async () => {
      if (!stopReading()) return;
      try {
        const body = Buffer.concat(chunks, size);
        const actual = createHmac('sha256', key).update(body).digest();
        if (!timingSafeEqual(actual, expected.digest)) return reply('signature_mismatch', mismatchDetails(request, size));
        await storeWatchBody(paths.raw, body);
      } catch (error) {
        return reply('storage_error', errorDetails(error));
      } finally {
        inFlight--;
      }
      reply();
    });
    if (expectation === '100-continue' && request.socket.writable) response.writeContinue();
  }
}

if (import.meta.main) {
  process.umask(0o077);
  function fail(error: unknown): void {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
  try {
    const home = process.env.HEALTH_HUB_HOME;
    if (!home) throw new Error('The watch receiver requires HEALTH_HUB_HOME');
    const server = await createWatchReceiver(home);
    server.on('error', fail);
    server.listen(8788, '127.0.0.1');
  } catch (error) {
    fail(error);
  }
}
