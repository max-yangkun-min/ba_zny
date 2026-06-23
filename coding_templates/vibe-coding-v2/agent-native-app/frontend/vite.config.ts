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
        host: '0.0.0.0',
        port: 5000,
        hmr: {
            overlay: false,
        },
        proxy: {
            // 所有 /api 和 /socket.io 默认代理到 BA 后端（SDK 需要）
            '/api': {
                target: 'http://localhost:8020',
                changeOrigin: true,
            },
            '/socket.io': {
                target: 'http://localhost:8020',
                changeOrigin: true,
                ws: true,
            },
            // 模板自身后端的非 /api 路由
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
            '/events': {
                target: 'http://localhost:5001',
                changeOrigin: true,
            },
        },
    },
});
