delete process.env.DEBUG;
process.umask(0o077);
try {
  const port = process.env.HEALTH_HUB_PORT;
  if (!port || !/^[1-9][0-9]{0,4}$/.test(port)) throw new Error('Missing or invalid HEALTH_HUB_PORT.');
  const { startService } = await import('./http/service.ts');
  const service = await startService({
    issuer: process.env.HEALTH_HUB_ISSUER ?? '',
    port: Number(port),
    features: { devInteractions: { enabled: false } },
  });
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (closing) return;
      closing = true;
      void service.close().catch(() => { process.exitCode = 1; });
    });
  }
} catch {
  console.error('health-hub: service startup failed. Check the public HTTPS origin, loopback port, archive and private OAuth enrollment.');
  process.exitCode = 1;
}
