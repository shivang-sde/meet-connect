import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// ─────────────────────────────────────────────────────────────
// vite.config.js  —  Allatone Connect
// ─────────────────────────────────────────────────────────────
// Dev server on 5190; /api (and the live socket.io connection at
// /api/socket) go to the Allatone Connect server on localhost:3200,
// so the browser sees one origin and the sign-in cookie just works.
// ─────────────────────────────────────────────────────────────

const API = 'http://localhost:3200';

export default defineConfig({
  plugins: [react()],
  build: {
    rollupOptions: {
      output: {
        // big libraries in their own files: cached across deploys of the app code
        manualChunks(id) {
          if (!id.includes('node_modules')) return undefined;
          if (/[\/]livekit-client[\/]/.test(id)) return 'livekit';
          if (/[\/](react|react-dom|react-router|react-router-dom|scheduler)[\/]/.test(id)) return 'react';
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5190,
    cors: { origin: ['http://localhost:3000','http://localhost:8090','http://localhost:8080'], credentials: true },
    proxy: {
      // live updates (socket.io WebSocket) — must come before /api
      '/api/socket': { target: API, ws: true, changeOrigin: true },
      '/api': { target: API, changeOrigin: true, secure: false },
      '/downloads': { target: API, changeOrigin: true, secure: false },
    },
  },
});
