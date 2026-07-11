import { defineConfig } from '@hey-api/openapi-ts';

export default defineConfig({
    input: 'http://127.0.0.1:10101/openapi.json',
    output: 'src/client',
    plugins: ['@hey-api/client-fetch'],
});
