import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    allowedHosts: ['tunnel-5173.alfredji.com'],
    proxy: { '/api': 'http://127.0.0.1:3001' },
  },
  build: { outDir: '../dist/frontend', emptyOutDir: true },
});
