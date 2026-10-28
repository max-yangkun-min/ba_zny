import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { readFileSync } from 'node:fs';

// RenderHtml injects this same-origin runtime; share BA's offline asset.
const htmlTailwind = readFileSync(new URL('../../web/apps/web/public/tailwindcss.js', import.meta.url));

export default defineConfig(({ command }) => ({
  resolve: { dedupe: ['react', 'react-dom'] },
  plugins: [react(), tailwind(), {
    name: 'html-preview-runtime',
    buildStart() { if (command === 'build') this.emitFile({ type: 'asset', fileName: 'tailwindcss.js', source: htmlTailwind }); },
    configureServer(server) {
      server.middlewares.use('/tailwindcss.js', (_request, response) => {
        response.setHeader('Content-Type', 'application/javascript');
        response.end(htmlTailwind);
      });
    },
  }],
  build: { outDir: 'dist/web' },
  server: {
    port: 5173,
    proxy: { '/api': { target: 'http://127.0.0.1:3100', ws: true } },
  },
}));
