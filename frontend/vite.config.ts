import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react()],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    allowedHosts: ['tunnel-5173.alfredji.com', "b9c6-84-217-53-188.ngrok-free.app"],
    proxy: { '/api': 'http://127.0.0.1:3001' },
  },
  build: { outDir: '../dist/frontend', emptyOutDir: true },
});
