import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

// https://vite.dev/config/
export default defineConfig({
    plugins: [react(), tailwindcss()],
    resolve: {
        alias: {
            '@': path.resolve(__dirname, './src'),
        },
    },
    server: {
        host: '0.0.0.0', // 监听所有网络接口
        port: 5000,
        hmr: {
            overlay: false,
        },
        proxy: {
            '/api': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
            '/docs': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
            '/redoc': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
            '/openapi.json': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
            '/socket.io': {
                target: 'http://localhost:5001',
                changeOrigin: true,
                ws: true,
            },
            '/events': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
        },
    },
});
