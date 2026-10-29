import react from '@vitejs/plugin-react';
import { defineConfig, type ViteDevServer } from 'vite';
import { handleApi as handleSdkApi } from './server/api.ts';
import { handleApi as handleDirectApi } from './server-direct/api.ts';

// BACKEND=python 时 /api 转发给 server-python（uvicorn，默认 127.0.0.1:8000）；
// BACKEND=direct 时由 server-direct/api.ts 直接调用控制面（云 API 或 OpenAPI）与 ACP 接口；
// 其余情况由 server/api.ts 经 SDK 处理
const backend = process.env.BACKEND;
const pythonBackend = backend === 'python';
const handleApi = backend === 'direct' ? handleDirectApi : handleSdkApi;

export default defineConfig({
    plugins: [
        react(),
        ...(pythonBackend
            ? []
            : [
                  {
                      // 页面与接口同一个进程、同一个端口：/api/* 交给 Node 中间件处理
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
