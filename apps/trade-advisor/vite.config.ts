import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import {fileURLToPath,URL} from 'node:url';
const proxy = { '/api': { target: 'http://127.0.0.1:21031' } };
export default defineConfig({
  plugins: [react(),tailwindcss()],
  // Workspace SDK development dependencies must share the host React dispatcher.
  resolve: { alias: {'@': fileURLToPath(new URL('./src',import.meta.url))}, dedupe: ['react', 'react-dom'] },
  server: { host: '127.0.0.1', port: 21030, strictPort: true, proxy },
  preview: { host: '127.0.0.1', port: 21030, strictPort: true, proxy },
  build: { outDir: 'dist/web', emptyOutDir: true },
});
