import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    // Extra hostnames for a preview tunnel, comma separated, e.g. DEV_ALLOWED_HOSTS=preview.example.com
    allowedHosts: (process.env.DEV_ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    proxy: { '/api': 'http://127.0.0.1:3001' },
  },
  build: { outDir: '../dist/frontend', emptyOutDir: true },
});
