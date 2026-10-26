#!/usr/bin/env bash
# 一行命令启动示例：./start.sh node 或 ./start.sh python（默认 node）
# node   —— /api 由 server/api.ts 的 Node 中间件处理（与 vite 同进程）
# python —— /api 由 server-python 的 FastAPI 提供（127.0.0.1:8000），vite 转发
set -euo pipefail
cd "$(dirname "$0")"

backend="${1:-node}"

if [ ! -d node_modules ]; then
    npm install
fi

case "$backend" in
    node)
        exec npm run dev
        ;;
    python)
        # Python 服务与 vite 都由本脚本管理：Ctrl+C 或 kill 本脚本时一并结束
        (cd server-python && exec uv run main.py) &
        py_pid=$!
        cleanup() {
            kill "$py_pid" 2>/dev/null || true
            if [ -n "${vite_pid:-}" ]; then
                kill "$vite_pid" 2>/dev/null || true
            fi
        }
        trap cleanup EXIT
        trap 'cleanup; exit 130' INT
        trap 'cleanup; exit 143' TERM
        BACKEND=python npm run dev &
        vite_pid=$!
        wait "$vite_pid"
        ;;
    *)
        echo "用法：./start.sh [node|python]（默认 node）" >&2
        exit 1
        ;;
esac
