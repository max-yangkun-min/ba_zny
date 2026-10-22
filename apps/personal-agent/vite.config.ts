import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';

export default defineConfig({
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [react(), tailwind()],
  build: { outDir: 'dist/web' },
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:3100', ws: true } },
  },
});
