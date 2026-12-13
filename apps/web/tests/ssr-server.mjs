import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Each caller owns its module graph and closes it after rendering. Vite can
// bind the default WebSocket port in middleware mode even with HMR disabled.
export function createSsrServer(logLevel) {
  return createServer({
    root: fileURLToPath(new URL('..', import.meta.url)),
    appType: 'custom',
    logLevel,
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false },
  });
}
