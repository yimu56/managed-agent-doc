# 示例 Python 服务端的全部 SDK 调用都在这个文件里，与 server/api.ts 的 Node 版
# 行为一致：页面把凭证放在请求头里发过来，这里用它创建 ManagedAgentClient。
# 服务只监听 127.0.0.1（uvicorn 默认），凭证不出本机，也不写日志。
from __future__ import annotations

import asyncio
import json
import time
import uuid
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, StreamingResponse
from managed_agent_sdk import (
    AuthError,
    CapiOpts,
    ClientOpts,
    CloudAgentError,
    Credentials,
    ManagedAgentClient,
    MessageListOpts,
    OpenApiOpts,
    PageOpts,
    PromptOpts,
    QuestionAnswer,
    QuestionRequest,
    Session,
)

app = FastAPI()

# ── 客户端缓存（按凭证） ──────────────────────────────────


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.message = message


class PendingAnswer:
    """等待页面作答的提问。future 由作答接口 set_result。"""

    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.future: asyncio.Future[QuestionAnswer] = asyncio.get_running_loop().create_future()


class ClientEntry:
    """同一组凭证的客户端：会话对象带着数据面连接，缓存复用避免每轮重新建连。"""

    def __init__(self, secret: str, client: ManagedAgentClient) -> None:
        self.secret = secret
        self.client = client
        self.sessions: dict[str, asyncio.Future[Session]] = {}
        # 按 requestId 登记的待答提问，只能由同一组凭证作答
        self.questions: dict[str, PendingAnswer] = {}


clients: dict[str, ClientEntry] = {}


def entry_for(request: Request) -> ClientEntry:
    """按请求头里的凭证取客户端：OpenAPI（企业 ID + API key）或云 API。"""
    enterprise_id = request.headers.get("x-enterprise-id")
    api_key = request.headers.get("x-api-key")
    secret_id = request.headers.get("x-secret-id")
    secret_key = request.headers.get("x-secret-key")

    if enterprise_id and api_key:
        cache_key = f"openapi:{enterprise_id}"
        secret = api_key
        client = ManagedAgentClient(
            ClientOpts(openapi=OpenApiOpts(enterprise_id=enterprise_id, api_key=api_key))
        )
    elif secret_id and secret_key:
        cache_key = f"capi:{secret_id}"
        secret = secret_key
        client = ManagedAgentClient(
            ClientOpts(capi=CapiOpts(credentials=Credentials(secret_id=secret_id, secret_key=secret_key)))
        )
    else:
        raise HttpError(
            401,
            "请先在顶部选择接入方式并填写凭证（云 API 的 SecretId / SecretKey，"
            "或 OpenAPI 的企业 ID 与 API key）",
        )

    hit = clients.get(cache_key)
    if hit is not None and hit.secret == secret:
        return hit
    entry = ClientEntry(secret, client)
    clients[cache_key] = entry
    return entry


async def get_session(entry: ClientEntry, session_id: str) -> Session:
    task = entry.sessions.get(session_id)
    if task is None:

        def _cleanup(done: asyncio.Task[Session]) -> None:
            if done.cancelled() or done.exception() is not None:
                entry.sessions.pop(session_id, None)

        task = asyncio.create_task(entry.client.sessions.get(session_id))
        task.add_done_callback(_cleanup)
        entry.sessions[session_id] = task
    return await task


# ── 接口 ────────────────────────────────────────────────


@app.get("/api/agents")
async def list_agents(request: Request) -> list[dict[str, str]]:
    entry = entry_for(request)
    page = await entry.client.agents.list(PageOpts(limit=100))
    return [
        {"id": a["AgentId"], "name": a.get("AgentName") or a["AgentId"]}
        for a in page.items
        if a.get("AgentId")
    ]


@app.get("/api/agents/{agent_id}/sessions")
async def list_sessions(agent_id: str, request: Request) -> list[dict[str, str]]:
    entry = entry_for(request)
    agent = await entry.client.agents.get(agent_id)
    page = await agent.sessions.list(PageOpts(limit=100))
    return [
        {
            "id": s["SessionId"],
            "name": s.get("SessionName") or s.get("CreatedTime") or s["SessionId"],
        }
        for s in page.items
        if s.get("SessionId")
    ]


@app.post("/api/agents/{agent_id}/sessions")
async def create_session(agent_id: str, request: Request) -> dict[str, str]:
    entry = entry_for(request)
    agent = await entry.client.agents.get(agent_id)
    session = await agent.sessions.create()
    future: asyncio.Future[Session] = asyncio.get_running_loop().create_future()
    future.set_result(session)
    entry.sessions[session.session_id] = future
    info = await session.info()
    return {"id": session.session_id, "name": info.get("CreatedTime") or "新会话"}


# ── 工具调用的展示信息 ──────────────────────────────────

# 单个字段最多推给页面的字符数，避免读大文件时一次推几 MB
MAX_TOOL_TEXT = 4000
# 依次尝试作为一句话简述的输入字段
DETAIL_KEYS = ["description", "command", "file_path", "path", "pattern", "query", "url", "skill"]

# 历史消息里的工具状态是大写枚举，流式通知里是小写，统一成页面的三种状态
HISTORY_TOOL_STATUS: dict[str, str] = {
    "PENDING": "running",
    "IN_PROGRESS": "running",
    "SUCCEEDED": "done",
    "FAILED": "failed",
}
STREAM_TOOL_STATUS: dict[str, str] = {
    "pending": "running",
    "in_progress": "running",
    "completed": "done",
    "failed": "failed",
}


def clip(text: str, max_len: int = MAX_TOOL_TEXT) -> str:
    if len(text) <= max_len:
        return text
    return f"{text[:max_len]}\n…（共 {len(text)} 字，已截断）"


def parse_json(value: Any) -> Any:
    """历史里的输入输出是 JSON 字符串，能解析就解析，便于格式化。"""
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except ValueError:
        return value


def describe_input(raw: Any) -> dict[str, Any]:
    """输入参数：格式化为缩进 JSON，同时挑一个字段作为简述。"""
    value = parse_json(raw)
    if value is None or value == "" or value == []:
        return {}
    if not isinstance(value, (dict, list)):
        return {"input": clip(str(value))}
    detail = _detail_of(value)
    return {"input": clip(json.dumps(value, ensure_ascii=False, indent=2)), "detail": detail}


def _detail_of(value: Any) -> str | None:
    """一句话简述：输入里的命令、文件路径等，或 AskUserQuestion 的各题题面。"""
    if isinstance(value, dict):
        for key in DETAIL_KEYS:
            item = value.get(key)
            if isinstance(item, str) and item:
                return item.split("\n")[0][:80]
        return questions_detail(value.get("questions"))
    return None


def questions_detail(questions: Any) -> str | None:
    if not isinstance(questions, list):
        return None
    texts = [
        q.get("question") or q.get("header")
        for q in questions
        if isinstance(q, dict) and (q.get("question") or q.get("header"))
    ]
    return "；".join(texts)[:80] if texts else None


def output_text(raw: Any) -> str | None:
    """输出文本。服务端常把输出包成 {text} 或 [{text}]，这里统一取出可读文本。"""
    value = parse_json(raw)
    if value is None or value == "" or value == []:
        return None
    if isinstance(value, str):
        return clip(value)
    items = value if isinstance(value, list) else [value]
    texts: list[str] = []
    for item in items:
        if isinstance(item, dict):
            if item.get("type") == "diff" and isinstance(item.get("path"), str):
                new_text = item.get("newText")
                texts.append(f"修改 {item['path']}\n{new_text if isinstance(new_text, str) else ''}")
                continue
            inner = item.get("content") if item.get("type") == "content" else item
            if isinstance(inner, dict) and isinstance(inner.get("text"), str):
                texts.append(inner["text"])
                continue
        texts.append(json.dumps(item, ensure_ascii=False, indent=2))
    return clip("\n\n".join(texts))


# ── 通知 → 页面事件 ──────────────────────────────────────


def _get(obj: Any, snake: str, camel: str | None = None) -> Any:
    """读通知里的字段：pydantic 模型是 snake_case，RawSessionNotification 的原始 dict 是 camelCase。"""
    if obj is None:
        return None
    for name in (snake, camel or snake):
        value = getattr(obj, name, None)
        if value is not None:
            return value
    if isinstance(obj, dict):
        for name in (snake, camel or snake):
            if name in obj:
                return obj[name]
    return None


def to_stream_event(notification: Any, tool_starts: dict[str, float]) -> dict[str, Any] | None:
    """把 ACP 通知转成页面需要的事件，其余通知类型（计划、模式切换等）不展示。"""
    update = getattr(notification, "update", None)
    kind = _get(update, "session_update", "sessionUpdate")
    if kind in ("agent_message_chunk", "agent_thought_chunk"):
        content = _get(update, "content")
        text = _get(content, "text") if _get(content, "type") == "text" else None
        return {"type": "text" if kind == "agent_message_chunk" else "thought", "text": text} if text else None
    if kind == "usage_update":
        # used/size 是协议字段（上下文水位）；其余是服务端扩展字段（本轮消耗与模型）
        event: dict[str, Any] = {"type": "usage"}
        for key, names in {
            "used": ("used", None),
            "size": ("size", None),
            "inputTokens": ("input_tokens", "inputTokens"),
            "outputTokens": ("output_tokens", "outputTokens"),
            "cachedReadTokens": ("cached_read_tokens", "cachedReadTokens"),
            "cachedWriteTokens": ("cached_write_tokens", "cachedWriteTokens"),
            "model": ("model", None),
        }.items():
            value = _get(update, names[0], names[1])
            if value is not None:
                event[key] = value
        return event
    if kind in ("tool_call", "tool_call_update"):
        call_id = _get(update, "tool_call_id", "toolCallId")
        if call_id is None:
            return None
        status = STREAM_TOOL_STATUS.get(_get(update, "status") or "")
        if call_id not in tool_starts:
            tool_starts[call_id] = time.time()
        finished = status in ("done", "failed")
        event = {"type": "tool", "id": call_id, "status": status}
        title = _get(update, "title")
        if title is not None:
            event["title"] = title
        event.update(describe_input(_get(update, "raw_input", "rawInput")))
        # 优先用原始输出；没有时退回协议的 content 块
        output = output_text(_get(update, "raw_output", "rawOutput")) or output_text(
            _get(update, "content")
        )
        if output is not None:
            event["output"] = output
        if finished:
            event["durationMs"] = round((time.time() - tool_starts[call_id]) * 1000)
        return event
    return None


# ── 历史消息的归并（与 src/types.ts 的 applyEvent 一致） ──


def apply_event(parts: list[dict[str, Any]], event: dict[str, Any]) -> list[dict[str, Any]]:
    kind = event.get("type")
    if kind in ("text", "thought"):
        last = parts[-1] if parts else None
        if last is not None and last.get("kind") == kind:
            return [*parts[:-1], {**last, "text": last["text"] + event["text"]}]
        return [*parts, {"kind": kind, "text": event["text"]}]
    if kind == "tool":
        # 更新事件里缺失的字段不能覆盖已有值
        changed = {k: v for k, v in event.items() if k != "type" and v is not None and v != ""}
        changed["id"] = event["id"]
        for i, part in enumerate(parts):
            if part.get("kind") == "tool" and part.get("id") == event["id"]:
                return [*parts[:i], {**part, **changed}, *parts[i + 1 :]]
        return [*parts, {"kind": "tool", "status": "running", **changed}]
    if kind == "question":
        question = {k: v for k, v in event.items() if k not in ("type", "toolCallId")}
        # 提问可能比 tool_call 通知先到，先建一个工具调用，后续通知按 id 合并进来
        qid = event.get("toolCallId") or question["requestId"]
        for i, part in enumerate(parts):
            if part.get("kind") == "tool" and part.get("id") == qid:
                return [*parts[:i], {**part, "question": question}, *parts[i + 1 :]]
        return [
            *parts,
            {"kind": "tool", "id": qid, "title": "AskUserQuestion", "status": "running", "question": question},
        ]
    if kind == "question_end":
        return [
            {**p, "question": None}
            if p.get("kind") == "tool" and (p.get("question") or {}).get("requestId") == event["requestId"]
            else p
            for p in parts
        ]
    return parts


def interrupt_running_tools(parts: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """本轮结束后把仍在运行的工具调用标为已中断（与 src/types.ts 一致）。"""
    return [
        {**p, "status": "interrupted", "question": None}
        if p.get("kind") == "tool" and (p.get("status") or "running") == "running"
        else p
        for p in parts
    ]


@app.get("/api/sessions/{session_id}/messages")
async def list_messages(session_id: str, request: Request) -> list[dict[str, Any]]:
    """切换到已有会话时加载历史。一轮回复可能分成多段 ASSISTANT 事件，合并成一条助手消息。"""
    entry = entry_for(request)
    session = await get_session(entry, session_id)
    page = await session.messages(MessageListOpts(limit=100))
    if page.total_count > len(page.items):
        # 只显示最近 100 条
        page = await session.messages(
            MessageListOpts(limit=100, offset=page.total_count - 100)
        )
    events = sorted(page.items, key=lambda e: e.get("Sequence") or 0)
    out: list[dict[str, Any]] = []

    def assistant() -> dict[str, Any]:
        last = out[-1] if out else None
        if last is not None and last["role"] == "assistant":
            return last
        created: dict[str, Any] = {"role": "assistant", "parts": []}
        out.append(created)
        return created

    for e in events:
        event_type = e.get("EventType")
        if event_type == "USER":
            content = (e.get("Message") or {}).get("Content")
            if content:
                out.append({"role": "user", "parts": [{"kind": "text", "text": content}]})
        elif event_type == "ASSISTANT":
            message = e.get("Message") or {}
            # 只有一轮收尾的 ASSISTANT 事件带 TokenUsage，数值是整轮累计
            tokens = message.get("TokenUsage")
            if tokens:
                usage = {}
                if tokens.get("InputTokens") is not None:
                    usage["inputTokens"] = tokens["InputTokens"]
                if tokens.get("OutputTokens") is not None:
                    usage["outputTokens"] = tokens["OutputTokens"]
                if tokens.get("TotalTokens") is not None:
                    usage["totalTokens"] = tokens["TotalTokens"]
                assistant()["usage"] = usage
            content = message.get("Content")
            if content:
                msg = assistant()
                # 分段之间补空行，避免两段 Markdown 粘连
                text = (
                    f"\n\n{content}"
                    if msg["parts"] and msg["parts"][-1].get("kind") == "text"
                    else content
                )
                msg["parts"] = apply_event(msg["parts"], {"type": "text", "text": text})
        elif e.get("ToolCall"):
            call = e["ToolCall"]
            msg = assistant()
            described = describe_input(call.get("Input"))
            event = {
                "type": "tool",
                "id": call.get("ToolCallId") or str(e.get("Sequence")),
                "title": call.get("ToolName"),
                "status": HISTORY_TOOL_STATUS.get(call.get("Status") or ""),
            }
            event.update(described)
            output = output_text(call.get("Output"))
            if output is not None:
                event["output"] = output
            if call.get("DurationMs") is not None:
                event["durationMs"] = call["DurationMs"]
            msg["parts"] = apply_event(msg["parts"], event)
    # 页面只在本页没有进行中的一轮时加载历史，历史里的每一轮都已结束
    return [{**m, "parts": interrupt_running_tools(m["parts"])} for m in out]


# ── 提问（AskUserQuestion） ──────────────────────────────


def question_payload(request: QuestionRequest) -> dict[str, Any]:
    return {
        "questions": [
            {
                "key": q.key,
                "question": q.question,
                "header": q.header,
                "options": [
                    {"label": o.label, "description": o.description} for o in q.options
                ],
                "multiSelect": q.multi_select,
            }
            for q in request.questions
        ]
    }


async def ask_page(
    entry: ClientEntry,
    session_id: str,
    send: Any,
    question_request: QuestionRequest,
) -> QuestionAnswer:
    """把提问推给页面，等页面经 POST /sessions/:id/questions/:requestId 作答。

    本轮结束或被停止时，回调所在的 task 被 SDK 取消，finally 收起页面上的表单。
    """
    request_id = str(uuid.uuid4())
    pending = PendingAnswer(session_id)
    entry.questions[request_id] = pending
    try:
        send(
            {
                "type": "question",
                "requestId": request_id,
                "toolCallId": question_request.tool_call_id,
                **question_payload(question_request),
            }
        )
        return await pending.future
    finally:
        entry.questions.pop(request_id, None)
        send({"type": "question_end", "requestId": request_id})


# ── 发送消息（SSE） ─────────────────────────────────────

# 队列里的流结束标记
_STREAM_END = object()


def describe(err: BaseException) -> dict[str, Any]:
    return {
        "message": str(err) or err.__class__.__name__,
        # SDK 的错误都带 request_id，报障时带上它
        "requestId": err.request_id if isinstance(err, CloudAgentError) else None,
    }


@app.post("/api/sessions/{session_id}/prompt")
async def prompt(session_id: str, request: Request) -> StreamingResponse:
    body = await request.json()
    text = body.get("text")
    mcp_key = body.get("mcpKey")
    if not isinstance(text, str) or not text.strip():
        raise HttpError(400, "消息不能为空")
    if mcp_key is not None and not isinstance(mcp_key, dict):
        raise HttpError(400, "mcpKey 必须是 JSON 对象")
    entry = entry_for(request)
    session = await get_session(entry, session_id)

    queue: asyncio.Queue[Any] = asyncio.Queue()
    # 浏览器断开（关页面、刷新）时置位，SDK 会通知服务端取消
    cancel_event = asyncio.Event()
    tool_starts: dict[str, float] = {}

    def send(event: dict[str, Any]) -> None:
        queue.put_nowait(event)

    def on_chunk(notification: Any) -> None:
        event = to_stream_event(notification, tool_starts)
        if event is not None:
            send(event)

    async def on_question(question_request: QuestionRequest) -> QuestionAnswer:
        return await ask_page(entry, session_id, send, question_request)

    async def run() -> None:
        try:
            result = await session.prompt(
                text,
                PromptOpts(
                    on_chunk=on_chunk,
                    on_question=on_question,
                    cancel_event=cancel_event,
                    # 连接器的动态 API Key，只对本轮生效，页面填了才传
                    mcp_key=mcp_key,
                ),
            )
            done: dict[str, Any] = {
                "type": "done",
                "stopReason": result.stop_reason,
                "traceId": result.trace_id,
            }
            if result.refusal is not None:
                done["refusal"] = {
                    "details": result.refusal.details,
                    "requestId": result.refusal.request_id,
                }
            if result.usage is not None:
                usage: dict[str, Any] = {}
                for key, field in {
                    "totalTokens": "total_tokens",
                    "inputTokens": "input_tokens",
                    "outputTokens": "output_tokens",
                    "cachedReadTokens": "cached_read_tokens",
                    "cachedWriteTokens": "cached_write_tokens",
                    "model": "model",
                }.items():
                    value = getattr(result.usage, field)
                    if value is not None:
                        usage[key] = value
                done["usage"] = usage
            send(done)
        except Exception as err:  # SSE 通道里任何错误都推给页面
            if not cancel_event.is_set():
                send({"type": "error", **describe(err)})
        finally:
            queue.put_nowait(_STREAM_END)

    async def gen():
        task = asyncio.create_task(run())
        try:
            while True:
                event = await queue.get()
                if event is _STREAM_END:
                    break
                yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
        finally:
            # 正常收尾或浏览器断开都走这里；置位让 SDK 向服务端发取消
            cancel_event.set()
            try:
                await asyncio.wait_for(asyncio.shield(task), timeout=5)
            except (asyncio.TimeoutError, asyncio.CancelledError):
                task.cancel()

    return StreamingResponse(
        gen(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"}
    )


@app.post("/api/sessions/{session_id}/questions/{request_id}")
async def answer_question(session_id: str, request_id: str, request: Request) -> dict[str, bool]:
    """回答 Agent 的提问：提交（answers 以 q_0、q_1 为键）或跳过。"""
    entry = entry_for(request)
    pending = entry.questions.get(request_id)
    if pending is None or pending.session_id != session_id:
        raise HttpError(404, "这个提问已经结束")
    body = await request.json()
    if body.get("type") == "skip":
        pending.future.set_result(QuestionAnswer(type="skip"))
    elif body.get("type") == "submit" and _is_answers(body.get("answers")):
        # 作答键与单选、多选是否匹配由 SDK 校验，不匹配时本轮以 ValidationError 结束
        pending.future.set_result(QuestionAnswer(type="submit", answers=body["answers"]))
    else:
        raise HttpError(400, "回答的格式不对")
    return {"ok": True}


def _is_answers(value: Any) -> bool:
    if not isinstance(value, dict):
        return False
    for item in value.values():
        if isinstance(item, str):
            continue
        if isinstance(item, list) and all(isinstance(v, str) for v in item):
            continue
        return False
    return True


@app.post("/api/sessions/{session_id}/cancel")
async def cancel(session_id: str, request: Request) -> dict[str, bool]:
    """停止生成。取消后服务端回的 stopReason 可能是 cancelled 也可能是 end_turn，页面以自己的标记为准。"""
    entry = entry_for(request)
    session = await get_session(entry, session_id)
    await session.cancel()
    return {"ok": True}


# ── 错误出口 ────────────────────────────────────────────


@app.exception_handler(HttpError)
async def http_error_handler(_request: Request, err: HttpError) -> JSONResponse:
    return JSONResponse({"message": err.message}, status_code=err.status)


@app.exception_handler(AuthError)
async def auth_error_handler(_request: Request, err: AuthError) -> JSONResponse:
    return JSONResponse(describe(err), status_code=401)


@app.exception_handler(Exception)
async def exception_handler(_request: Request, err: Exception) -> JSONResponse:
    return JSONResponse(describe(err), status_code=500)


def main() -> None:
    import uvicorn

    # 只监听本机：接口会收到凭证，不要暴露到局域网
    uvicorn.run(app, host="127.0.0.1", port=8000)


if __name__ == "__main__":
    main()
