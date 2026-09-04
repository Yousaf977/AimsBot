import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Proxies /api requests to the local backend during development so the
// dashboard can be run standalone with `npm run dev` without CORS setup.
export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
      // WhatsApp calling's WebSocket signaling (see callClient.js) - without
      // this, the browser's WS connection to /ws/calls hits Vite's own dev
      // server instead of the real backend, and fails immediately every
      // single time in dev mode (the actual root cause of calls never
      // reaching the server at all).
      '/ws': {
        target: 'ws://localhost:3000',
        ws: true,
      },
      // The public walk-in check-in form (backend routes/publicForms.js) -
      // without this, Vite's own SPA fallback swallows /apply in dev mode
      // and serves the React app instead of the plain form.
      '/apply': {
        target: 'http://localhost:3000',
        changeOrigin: true,
      },
    },
  },
});
