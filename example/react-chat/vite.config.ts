import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';
import { handleApi } from './server/api.ts';

export default defineConfig({
    plugins: [
        react(),
        {
            // 页面与接口同一个进程、同一个端口：/api/* 交给 server/api.ts 处理
            name: 'managed-agent-api',
            configureServer(server) {
                server.middlewares.use('/api', handleApi);
            },
        },
    ],
    // 只监听本机：接口会收到凭证，不要暴露到局域网
    server: { host: '127.0.0.1', port: 5173 },
});
