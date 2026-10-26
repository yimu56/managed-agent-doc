import react from '@vitejs/plugin-react';
import { defineConfig, type ViteDevServer } from 'vite';
import { handleApi } from './server/api.ts';

// BACKEND=python 时 /api 转发给 server-python（uvicorn，默认 127.0.0.1:8000），
// 其余情况由 server/api.ts 的 Node 中间件处理
const pythonBackend = process.env.BACKEND === 'python';

export default defineConfig({
    plugins: [
        react(),
        ...(pythonBackend
            ? []
            : [
                  {
                      // 页面与接口同一个进程、同一个端口：/api/* 交给 server/api.ts 处理
                      name: 'managed-agent-api',
                      configureServer(server: ViteDevServer) {
                          server.middlewares.use('/api', handleApi);
                      },
                  },
              ]),
    ],
    // 只监听本机：接口会收到凭证，不要暴露到局域网
    server: {
        host: '127.0.0.1',
        port: 5173,
        proxy: pythonBackend ? { '/api': 'http://127.0.0.1:8000' } : undefined,
    },
});
