import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function chromiumPath(): string | undefined {
  const commands = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  return [
    process.env.HH_TEST_CHROMIUM,
    process.env.CHROME_BIN,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/opt/google/chrome/chrome',
    ...commands.map(name => join('/usr/bin', name)),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap(dir => commands.map(name => join(dir, name))),
  ].find(path => path && existsSync(path));
}

export async function chromium(executable: string, directory: string, resolver: string, certificateHash: string) {
  const profile = mkdtempSync(join(directory, 'chromium-'));
  const chrome = spawn(executable, [
    '--headless', '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1',
    '--user-data-dir=' + profile,
    '--use-mock-keychain', '--password-store=basic', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--no-first-run', '--no-default-browser-check',
    ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    '--no-proxy-server', '--host-resolver-rules=' + resolver, '--ignore-certificate-errors-spki-list=' + certificateHash,
    'about:blank',
  ], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: join(profile, 'config'),
      XDG_DATA_HOME: join(profile, 'data'),
      XDG_CACHE_HOME: join(profile, 'cache'),
    },
  });

  let diagnostics = '';
  let exit: string | undefined;
  chrome.stderr.setEncoding('utf8');
  chrome.stderr.on('data', (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-4096); });
  chrome.once('error', error => { exit = error.message; });
  chrome.once('exit', (code, signal) => { exit = signal ?? String(code); });
  const closed = new Promise<void>(resolve => chrome.once('close', () => resolve()));

  // The readiness file avoids depending on launcher scripts to preserve extra file descriptors.
  async function endpoint(): Promise<string> {
    const deadline = performance.now() + 30_000;
    while (exit === undefined && performance.now() < deadline) {
      try {
        const [port, path] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n');
        if (port && /^\d+$/.test(port) && Number(port) > 0 && Number(port) < 65536
            && path && /^\/devtools\/browser\/[\w-]+$/.test(path)) {
          return `ws://127.0.0.1:${port}${path}`;
        }
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error;
      }
      await delay(50);
    }
    const failure = exit === undefined ? 'Chromium startup timed out.' : `Chromium exited during startup (${exit}).`;
    throw new Error(diagnostics ? failure + '\n' + diagnostics.trim() : failure);
  }

  let socket: WebSocket | undefined;
  async function close(): Promise<void> {
    socket?.close();
    const force = setTimeout(() => chrome.kill('SIGKILL'), 3000).unref();
    try {
      chrome.kill();
      await closed;
    } finally {
      clearTimeout(force);
      rmSync(profile, { recursive: true, force: true });
    }
  }

  try {
    const ws = socket = new WebSocket(await endpoint());
    await once(ws, 'open', { signal: AbortSignal.timeout(10_000) });
    type Message = { id?: number; result?: Record<string, unknown>; error?: unknown };
    let serial = 0;
    const pending = new Map<number, { resolve: (message: Record<string, unknown>) => void; reject: (error: Error) => void }>();
    ws.addEventListener('message', event => {
      if (typeof event.data !== 'string') return;
      const message = JSON.parse(event.data) as Message;
      if (message.id === undefined) return;
      const request = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) request?.reject(new Error('Chromium debugging command failed.'));
      else request?.resolve(message.result ?? {});
    });
    ws.addEventListener('close', () => {
      for (const request of pending.values()) request.reject(new Error('Chromium DevTools connection closed.'));
      pending.clear();
    }, { once: true });

    function send(method: string, params: Record<string, unknown> = {}, sessionId?: string) {
      const id = ++serial;
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        if (ws.readyState !== WebSocket.OPEN) return reject(new Error('Chromium DevTools connection closed.'));
        pending.set(id, { resolve, reject });
        ws.send(JSON.stringify({ id, method, params, sessionId }));
      });
    }

    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    if (typeof sessionId !== 'string') throw new Error('No Chromium debugging session.');
    return {
      close,
      navigate: (url: string) => send('Page.navigate', { url }, sessionId),
      async evaluate(expression: string) {
        const reply = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId);
        return (reply.result as { value?: unknown } | undefined)?.value;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
