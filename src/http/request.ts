import type { IncomingMessage, ServerResponse } from 'node:http';

export class RequestLimit extends Error {
  readonly status: number;

  constructor(status: number) {
    super('HTTP request limit');
    this.status = status;
  }
}

export function singleHeader(req: IncomingMessage, name: string): string | undefined {
  const values = req.headersDistinct[name];
  return values?.length === 1 ? values[0] : undefined;
}

export function json(res: ServerResponse, status: number, value?: unknown): void {
  res.statusCode = status;
  if (value === undefined) return void res.end();
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(value));
}

export async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  if (Number(singleHeader(req, 'content-length')) > limit) throw new RequestLimit(413);
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    if (!Buffer.isBuffer(chunk)) throw new RequestLimit(400);
    bytes += chunk.length;
    if (bytes > limit) throw new RequestLimit(413);
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new RequestLimit(400);
  }
}

export function setTrustedProxyHeaders(req: IncomingMessage, authority: string): void {
  const forwarded = (name: string) => name === 'forwarded' || name.startsWith('x-forwarded-') || name === 'host';
  for (const name of Object.keys(req.headers)) if (forwarded(name)) delete req.headers[name];
  for (let i = req.rawHeaders.length - 2; i >= 0; i -= 2) {
    if (forwarded(req.rawHeaders[i]!.toLowerCase())) req.rawHeaders.splice(i, 2);
  }
  req.headers.host = authority;
  req.headers['x-forwarded-host'] = authority;
  req.headers['x-forwarded-proto'] = 'https';
}
