import http from 'node:http';
import os from 'node:os';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * Development only: also serve the app on this PC's Wi-Fi/LAN address (e.g. http://192.168.1.13:5173)
 * so links in verification emails open on a phone on the same Wi-Fi. The main server keeps its usual
 * address (http://127.0.0.1:5173). Each LAN address is bound separately rather than 0.0.0.0, so this
 * works even when another program already listens on 0.0.0.0:5173. Set APP_PUBLIC_URL in .env to the
 * printed address.
 */
function lanAccess() {
  return {
    name: 'smartpark-lan-access',
    apply: 'serve',
    configureServer(server) {
      const extra = [];
      server.httpServer?.once('listening', () => {
        const { port } = server.httpServer.address();
        const addresses = Object.values(os.networkInterfaces()).flat()
          .filter((net) => net && net.family === 'IPv4' && !net.internal).map((net) => net.address);
        for (const address of addresses) {
          const lan = http.createServer(server.middlewares);
          // Hot reload and proxied websockets are handled by the main server's upgrade listeners.
          lan.on('upgrade', (req, socket, head) => server.httpServer.emit('upgrade', req, socket, head));
          lan.once('error', (error) => server.config.logger.warn(`  LAN access on ${address}:${port} unavailable (${error.code}).`));
          lan.listen(port, address, () => server.config.logger.info(`  ➜  Phone (same Wi-Fi): http://${address}:${port}/`));
          extra.push(lan);
        }
      });
      server.httpServer?.once('close', () => extra.forEach((lan) => lan.close()));
    }
  };
}

export default defineConfig({
  plugins: [react(), lanAccess()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true
      },
      '/uploads': {
        target: 'http://127.0.0.1:4000',
        changeOrigin: true
      },
      '/vision-stream': {
        target: 'http://127.0.0.1:8000',
        changeOrigin: true
      }
    }
  }
});
