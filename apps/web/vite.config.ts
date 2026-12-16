import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  server: {
    // The console talks to the API on 3002. Proxied rather than pointed at
    // directly so the browser sees one origin and CORS never enters into it.
    proxy: {
      '/v1': { target: 'http://localhost:3002', changeOrigin: true },
    },
  },
});
