// Package main 是 Managed Agent 的 Go 版最小可用示例。
//
// 设计取舍：**不引入任何第三方依赖，直接实现 ACP 协议**。
//
//	控制面  WorkBuddy OpenAPI（REST + Bearer / X-Api-Key）
//	数据面  ACP over Streamable HTTP（GET 建 SSE 长连接 / POST 发 JSON-RPC / DELETE 断开）
//
// 协议细节见 acp/README.md，各节的对应实现写在函数上方的注释里。
// 只依赖标准库的好处：没有 gcc 的环境 `CGO_ENABLED=0` 直接编译，二进制单文件可拷走。
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	mathrand "math/rand"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

// ── 常量：取自 acp/README.md §7「默认参数」 ──────────────────────────────

const (
	protocolVersion = 1
	sandboxCwd      = "/workspace" // 沙箱工作目录，由平台固定，不要改
	acpPath         = "/v1/agents/acp"

	controlPlaneBase = "https://www.workbuddy.cn"
	userAgent        = "managed-agent-quickstart-go/1.0.0"

	connectTimeout       = 30 * time.Second // GET 建连
	initializeTimeout    = 30 * time.Second
	postTimeout          = 30 * time.Second // 不含等待 prompt 结果
	heartbeatTimeout     = 60 * time.Second // 这么久没收到任何数据（含注释行）就重连
	closeTimeout         = 5 * time.Second
	defaultPromptTimeout = 180 * time.Second

	reconnectInitial = 1 * time.Second
	reconnectMax     = 30 * time.Second

	tokenLeeway   = 5 * time.Minute // 到期前 5 分钟换新
	tokenFallback = 3600            // ExpiresIn 缺失时按 1 小时估算
)

// ── 错误类型 ────────────────────────────────────────────────────────────

// apiError 是控制面（OpenAPI）返回的业务错误。
type apiError struct {
	Action    string
	Code      string // 与云 API 相同的错误码字符串，可能为空
	Message   string
	RequestID string
	HTTP      int
}

func (e *apiError) Error() string {
	var b strings.Builder
	fmt.Fprintf(&b, "%s 失败：%s", e.Action, e.Message)
	if e.Code != "" {
		fmt.Fprintf(&b, "（%s）", e.Code)
	}
	if e.HTTP != 0 {
		fmt.Fprintf(&b, " [HTTP %d]", e.HTTP)
	}
	if e.RequestID != "" {
		fmt.Fprintf(&b, " requestId=%s", e.RequestID)
	}
	return b.String()
}

// acpHTTPError 是数据面的 HTTP 层失败。retryable 决定要不要重连。
type acpHTTPError struct {
	Status    int
	Body      string
	RequestID string
	retryable bool
}

func (e *acpHTTPError) Error() string {
	body := e.Body
	if len(body) > 300 {
		body = body[:300] + "…"
	}
	return fmt.Sprintf("ACP HTTP %d：%s", e.Status, body)
}

// rpcError 是 JSON-RPC 层返回的 error 对象。
type rpcError struct {
	Code    int             `json:"code"`
	Message string          `json:"message"`
	Data    json.RawMessage `json:"data"`
}

func (e *rpcError) Error() string {
	return fmt.Sprintf("JSON-RPC 错误 %d：%s", e.Code, e.Message)
}

// ── 控制面：WorkBuddy OpenAPI ────────────────────────────────────────────

// controlPlane 封装 OpenAPI 的鉴权、请求与响应解析。
type controlPlane struct {
	base   string
	header http.Header
	client *http.Client
}

func newControlPlane(enterpriseID, apiKey, endpoint string) *controlPlane {
	if endpoint == "" {
		endpoint = controlPlaneBase
	}
	h := http.Header{}
	// pt_ 开头是幻影令牌，网关按 Bearer 置换；其余是开放平台 key
	if strings.HasPrefix(apiKey, "pt_") {
		h.Set("Authorization", "Bearer "+apiKey)
	} else {
		h.Set("X-Api-Key", apiKey)
	}
	return &controlPlane{
		base:   strings.TrimRight(endpoint, "/") + "/v2/enterprises/" + url.PathEscape(enterpriseID) + "/managedagent",
		header: h,
		client: &http.Client{Timeout: 30 * time.Second},
	}
}

// envelope 是 OpenAPI 的统一响应体。data 的键名是 camelCase。
type envelope struct {
	Code      json.RawMessage `json:"code"`
	Msg       string          `json:"msg"`
	Data      json.RawMessage `json:"data"`
	RequestID string          `json:"requestId"`
}

// call 发一次控制面请求，返回 data 段（键名仍是 camelCase，由调用方按需取）。
//
// 网关拒绝时的响应体不是 envelope 格式，有三种形态（acp/README.md §2.4）：
//
//	{"message":"invalid_format"}                 ck_ key 格式不对
//	{"error_description":"...","error":"..."}    pt_ 令牌无效或过期
//	{"error":{"message":"...","code":...,...}}   key 不属于该企业
func (c *controlPlane) call(ctx context.Context, action, method, path string, body any) (json.RawMessage, error) {
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return nil, fmt.Errorf("%s：序列化请求体失败：%w", action, err)
		}
		reader = bytes.NewReader(raw)
	}

	req, err := http.NewRequestWithContext(ctx, method, c.base+path, reader)
	if err != nil {
		return nil, err
	}
	for k, vs := range c.header {
		for _, v := range vs {
			req.Header.Set(k, v)
		}
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", userAgent)

	res, err := c.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s：请求失败：%w", action, err)
	}
	defer res.Body.Close()

	text, err := io.ReadAll(res.Body)
	if err != nil {
		return nil, fmt.Errorf("%s：读取响应失败：%w", action, err)
	}
	reqID := res.Header.Get("x-request-id")

	if !strings.Contains(res.Header.Get("Content-Type"), "json") {
		if res.StatusCode/100 == 2 && len(bytes.TrimSpace(text)) == 0 {
			return nil, nil
		}
		return nil, &apiError{Action: action, Message: "返回了非 JSON 响应", HTTP: res.StatusCode, RequestID: reqID}
	}

	var env envelope
	if err := json.Unmarshal(text, &env); err != nil {
		return nil, &apiError{Action: action, Message: "响应不是合法 JSON", HTTP: res.StatusCode, RequestID: reqID}
	}
	if env.RequestID != "" {
		reqID = env.RequestID
	}

	// code 可能是数字 0，也可能是错误码字符串
	var codeNum int
	if json.Unmarshal(env.Code, &codeNum) == nil && codeNum == 0 && res.StatusCode/100 == 2 {
		return env.Data, nil
	}
	var codeStr string
	if json.Unmarshal(env.Code, &codeStr) == nil && codeStr != "" {
		return nil, &apiError{Action: action, Code: codeStr, Message: env.Msg, HTTP: statusOfCode(codeStr), RequestID: reqID}
	}

	// 没有 code 字段：网关拒绝
	var gateway struct {
		Message          string `json:"message"`
		ErrorDescription string `json:"error_description"`
		Error            struct {
			Message string `json:"message"`
		} `json:"error"`
	}
	_ = json.Unmarshal(text, &gateway)
	msg := gateway.Message
	if msg == "" {
		msg = gateway.ErrorDescription
	}
	if msg == "" {
		msg = gateway.Error.Message
	}
	if msg == "" {
		msg = strings.TrimSpace(string(text))
	}
	return nil, &apiError{Action: action, Message: "网关拒绝：" + msg, HTTP: res.StatusCode, RequestID: reqID}
}

// statusOfCode 把云 API 错误码映射成大致对应的 HTTP 状态码，便于分类处理。
func statusOfCode(code string) int {
	switch {
	case strings.Contains(code, "AuthFailure"), strings.Contains(code, "Unauthorized"):
		return 401
	case strings.Contains(code, "Permission"), strings.Contains(code, "Forbidden"):
		return 403
	case strings.Contains(code, "NotFound"):
		return 404
	case strings.Contains(code, "LimitExceeded"), strings.Contains(code, "TooMany"):
		return 429
	case strings.Contains(code, "InvalidParameter"):
		return 400
	}
	return 502
}

// ── 控制面出参（只需要其中几个字段，其余忽略） ──────────────────────────

type endpointItem struct {
	EndpointType  string `json:"EndpointType"`
	EndpointType2 string `json:"endpointType"`
	URL           string `json:"Url"`
	URL2          string `json:"url"`
}

func (e *endpointItem) norm() {
	if e.EndpointType == "" {
		e.EndpointType = e.EndpointType2
	}
	if e.URL == "" {
		e.URL = e.URL2
	}
}

// sessionInfo 同时兼容两种命名：控制面出参是 PascalCase，但个别接口（如
// CreateAgentSession 的返回）也可能给 camelCase。json 包按字段顺序匹配第一个
// 存在的 tag，所以两种都写上，避免因为一个名字猜错就读出零值。
type sessionInfo struct {
	SessionID    string         `json:"SessionId"`
	SessionID2   string         `json:"sessionId"`
	AgentID      string         `json:"AgentId"`
	AgentID2     string         `json:"agentId"`
	Status       string         `json:"Status"`
	Status2      string         `json:"status"`
	Source       string         `json:"Source"`
	Source2      string         `json:"source"`
	Name         string         `json:"sessionName"`
	Name2        string         `json:"SessionName"`
	EndpointSet  []endpointItem `json:"EndpointSet"`
	EndpointSet2 []endpointItem `json:"endpointSet"`
}

// norm 把两种命名收敛到一套：谁有值用谁。
func (s *sessionInfo) norm() {
	if s.SessionID == "" {
		s.SessionID = s.SessionID2
	}
	if s.AgentID == "" {
		s.AgentID = s.AgentID2
	}
	if s.Status == "" {
		s.Status = s.Status2
	}
	if s.Source == "" {
		s.Source = s.Source2
	}
	if s.Name == "" {
		s.Name = s.Name2
	}
	if len(s.EndpointSet) == 0 {
		s.EndpointSet = s.EndpointSet2
	}
}

type tokenGrant struct {
	AccessToken string `json:"accessToken"`
	ExpiresIn   int    `json:"expiresIn"`
}

// tokenCache 缓存数据面 token：到期前 5 分钟换新，并发请求只换一次，401 时作废。
//
// token 是用户级的，同一用户的多个会话可以共用（acp/README.md §2.3）。
type tokenCache struct {
	mu        sync.Mutex
	token     string
	expiresAt time.Time
	epoch     int // 每次作废 +1：作废前发出的换取请求返回后不写缓存
	exchange  func(context.Context) (tokenGrant, error)
}

func (t *tokenCache) get(ctx context.Context) (string, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.token != "" && time.Now().Before(t.expiresAt.Add(-tokenLeeway)) {
		return t.token, nil
	}
	grant, err := t.exchange(ctx)
	if err != nil {
		return "", err
	}
	ttl := grant.ExpiresIn
	if ttl <= 0 {
		ttl = tokenFallback
	}
	t.token = grant.AccessToken
	t.expiresAt = time.Now().Add(time.Duration(ttl) * time.Second)
	if t.token == "" {
		return "", errors.New("服务端返回的 AccessToken 为空，通常是账号没有绑定企业身份")
	}
	return t.token, nil
}

func (t *tokenCache) invalidate() {
	t.mu.Lock()
	t.token = ""
	t.expiresAt = time.Time{}
	t.epoch++
	t.mu.Unlock()
}

// ── SSE 解析 ────────────────────────────────────────────────────────────

// sseEvent 是一条完整的 SSE 事件。注释行（以 `:` 开头）不算事件，但要算连接活跃。
type sseEvent struct {
	ID    string
	Event string
	Data  string
}

// readSSE 按 SSE 规范逐条读取事件，直到流结束或 ctx 取消。
//
// 只实现本协议用得到的部分：`id:` / `event:` / `data:` 三种字段、多行 data 拼接、
// 以 `:` 开头的注释。`retry:` 与 `\r\n` 换行也兼容。
func readSSE(ctx context.Context, r io.Reader, onEvent func(sseEvent), onActivity func()) error {
	sc := bufio.NewScanner(r)
	// 单个事件可能很大（一次工具调用的完整输入），默认 64KB 不够
	sc.Buffer(make([]byte, 0, 64*1024), 8*1024*1024)

	var ev sseEvent
	var data []string
	flush := func() {
		if ev.ID != "" || ev.Event != "" || len(data) > 0 {
			ev.Data = strings.Join(data, "\n")
			onEvent(ev)
		}
		ev = sseEvent{}
		data = data[:0]
	}

	for sc.Scan() {
		if err := ctx.Err(); err != nil {
			return err
		}
		line := strings.TrimSuffix(sc.Text(), "\r")
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			if onActivity != nil {
				onActivity() // 心跳注释：连接仍然活跃
			}
			continue
		}
		name, value, found := strings.Cut(line, ":")
		if !found {
			continue
		}
		value = strings.TrimPrefix(value, " ")
		switch name {
		case "id":
			ev.ID = value
		case "event":
			ev.Event = value
		case "data":
			if onActivity != nil {
				onActivity()
			}
			data = append(data, value)
		}
	}
	flush()
	if err := sc.Err(); err != nil {
		return err
	}
	return io.EOF
}

// ── JSON-RPC 消息 ───────────────────────────────────────────────────────

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *rpcError       `json:"error,omitempty"`
}

type deferred struct {
	ch   chan rpcMessage
	once sync.Once
}

func newDeferred() *deferred { return &deferred{ch: make(chan rpcMessage, 1)} }

func (d *deferred) resolve(m rpcMessage) {
	d.once.Do(func() { d.ch <- m })
}

// ── ACP 连接 ────────────────────────────────────────────────────────────

// acpConn 是一条 ACP 连接（Streamable HTTP）。
//
// 三条来源收到的 JSON-RPC 消息都交给 dispatch：
//   - GET 的 SSE 流（通知、Agent 反向请求、部分 RPC 结果）
//   - POST 返回的 SSE 流（session/prompt 的结果常从这里回）
//   - POST 返回的 application/json 响应体
//
// 按 id 把结果和请求对应起来，因此三条来源可以并发读。
type acpConn struct {
	acpURL          string
	sessionID       string
	getToken        func(context.Context) (string, error)
	invalidateToken func()
	client          *http.Client

	turnHeaders map[string]string // 本轮的 traceparent / X-Trace-Id

	mu         sync.Mutex
	connID     string
	lastEvent  string
	closed     bool
	lastActive time.Time
	nextID     int
	pending    map[string]*deferred
	streamCtx  context.Context
	streamStop context.CancelFunc
	ready      chan struct{}
	readyOnce  sync.Once
	streamErr  error

	// 通知与非请求消息的处理（由上层注入）
	onNotification func(method string, params json.RawMessage)
	onRequest      func(method string, params json.RawMessage) (any, error)

	debug func(format string, args ...any)
}

func newACPConn(acpURL, sessionID string, getToken func(context.Context) (string, error)) *acpConn {
	ctx, stop := context.WithCancel(context.Background())
	return &acpConn{
		acpURL:    acpURL,
		sessionID: sessionID,
		getToken:  getToken,
		client: &http.Client{
			// 不用 Client.Timeout：它会掐断长连接的读流。超时靠 context 控制。
			Transport: &http.Transport{
				Proxy:                 http.ProxyFromEnvironment,
				MaxIdleConnsPerHost:   4,
				IdleConnTimeout:       90 * time.Second,
				ResponseHeaderTimeout: connectTimeout,
			},
		},
		pending:    make(map[string]*deferred),
		streamCtx:  ctx,
		streamStop: stop,
		ready:      make(chan struct{}),
		nextID:     0,
		debug:      func(string, ...any) {},
	}
}

// header 组装通用请求头（acp/README.md §3.1）。
func (c *acpConn) header(ctx context.Context, withAcceptSSE bool) (http.Header, error) {
	token, err := c.getToken(ctx)
	if err != nil {
		return nil, err
	}
	h := http.Header{}
	h.Set("Authorization", "Bearer "+token)
	h.Set("X-Agent-Session-Id", c.sessionID)
	h.Set("User-Agent", userAgent)
	if c.connID != "" {
		h.Set("Acp-Connection-Id", c.connID)
	}
	if withAcceptSSE {
		h.Set("Accept", "text/event-stream")
	} else {
		h.Set("Accept", "application/json, text/event-stream")
	}
	for k, v := range c.turnHeaders {
		h.Set(k, v)
	}
	return h, nil
}

// open 建 GET 连接、等连接就绪，然后走 initialize 与 session/load。
func (c *acpConn) open(ctx context.Context) error {
	go c.runStream(false)

	select {
	case <-c.ready:
	case <-ctx.Done():
		return fmt.Errorf("等待 ACP 建连：%w", ctx.Err())
	}
	c.mu.Lock()
	err := c.streamErr
	c.mu.Unlock()
	if err != nil {
		return err
	}

	initCtx, cancel := context.WithTimeout(ctx, initializeTimeout)
	defer cancel()

	// initialize：声明没有本地文件系统与终端能力
	raw, err := c.request(initCtx, "initialize", map[string]any{
		"protocolVersion": protocolVersion,
		"clientCapabilities": map[string]any{
			"fs": map[string]any{"readTextFile": false, "writeTextFile": false},
		},
	})
	if err != nil {
		return fmt.Errorf("initialize：%w", err)
	}
	var initRes struct {
		AgentCapabilities struct {
			LoadSession bool `json:"loadSession"`
		} `json:"agentCapabilities"`
	}
	if err := json.Unmarshal(raw, &initRes); err != nil {
		return fmt.Errorf("initialize 结果解析失败：%w", err)
	}
	if !initRes.AgentCapabilities.LoadSession {
		return errors.New("Agent 不支持 session/load（agentCapabilities.loadSession 不为 true），无法继续")
	}

	// session/load：会话由控制面创建，数据面只载入，不调 session/new
	if _, err := c.request(ctx, "session/load", map[string]any{
		"sessionId":  c.sessionID,
		"cwd":        sandboxCwd,
		"mcpServers": []any{},
	}); err != nil {
		return fmt.Errorf("session/load：%w", err)
	}
	return nil
}

// runStream 跑 GET 长连接，断开就按指数退避重连。
//
// 重连只恢复连接，不重发已发出的 session/prompt（acp/README.md §3.4）。
func (c *acpConn) runStream(_ bool) {
	attempt := 0
	for {
		if c.streamCtx.Err() != nil {
			return
		}
		err := c.streamOnce()
		if c.streamCtx.Err() != nil {
			return
		}

		var httpErr *acpHTTPError
		if errors.As(err, &httpErr) && (httpErr.Status == 401 || httpErr.Status == 403) {
			// 401/403 重连不会改变结果，直接报给上层
			if httpErr.Status == 401 {
				c.invalidateToken()
			}
			c.fail(fmt.Errorf("ACP 建连被拒绝：%w", err))
			return
		}

		attempt++
		wait := backoff(attempt)
		c.debug("SSE 流断开（%v），%s 后第 %d 次重连", err, wait, attempt)
		select {
		case <-time.After(wait):
		case <-c.streamCtx.Done():
			return
		}
	}
}

// backoff 返回第 attempt 次重连的等待时间：逐次翻倍，最多 30 秒，±25% 抖动。
func backoff(attempt int) time.Duration {
	base := reconnectInitial << (attempt - 1)
	if base <= 0 || base > reconnectMax {
		base = reconnectMax
	}
	jitter := 1 + 0.25*(mathrand.Float64()*2-1)
	return time.Duration(float64(base) * jitter)
}

// streamOnce 建一次 GET 并读到流结束。
func (c *acpConn) streamOnce() error {
	ctx, cancel := context.WithCancel(c.streamCtx)
	defer cancel()

	h, err := c.header(ctx, true)
	if err != nil {
		return err
	}
	// 重连带 Last-Event-ID，从断点继续接收
	c.mu.Lock()
	if c.lastEvent != "" {
		h.Set("Last-Event-ID", c.lastEvent)
	}
	c.mu.Unlock()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.acpURL, nil)
	if err != nil {
		return err
	}
	req.Header = h

	res, err := c.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()

	if res.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return &acpHTTPError{
			Status:    res.StatusCode,
			Body:      string(body),
			RequestID: res.Header.Get("x-request-id"),
			retryable: res.StatusCode >= 500 || res.StatusCode == 429,
		}
	}
	connID := res.Header.Get("Acp-Connection-Id")
	if connID == "" {
		return errors.New("GET 响应头没有 Acp-Connection-Id，视为建连失败")
	}

	c.mu.Lock()
	c.connID = connID
	c.lastActive = time.Now()
	c.mu.Unlock()

	// 心跳看门狗：这么久没有任何数据就主动断开重连
	watchdog := time.AfterFunc(heartbeatTimeout, func() {
		c.debug("超过 %s 没有任何数据，判定连接失效", heartbeatTimeout)
		cancel()
	})
	defer watchdog.Stop()

	c.readyOnce.Do(func() { close(c.ready) })

	return readSSE(ctx, res.Body,
		func(ev sseEvent) { c.dispatch([]byte(ev.Data), ev.ID) },
		func() {
			watchdog.Reset(heartbeatTimeout)
			c.mu.Lock()
			c.lastActive = time.Now()
			c.mu.Unlock()
		},
	)
}

func (c *acpConn) fail(err error) {
	c.mu.Lock()
	if c.streamErr == nil {
		c.streamErr = err
	}
	pending := c.pending
	c.pending = make(map[string]*deferred)
	c.mu.Unlock()

	c.readyOnce.Do(func() { close(c.ready) })
	for _, d := range pending {
		d.resolve(rpcMessage{Error: &rpcError{Code: -32000, Message: err.Error()}})
	}
}

// dispatch 分派一条 JSON-RPC 消息（acp/README.md §3.3）。
func (c *acpConn) dispatch(data []byte, eventID string) {
	if len(bytes.TrimSpace(data)) == 0 {
		return
	}
	if eventID != "" {
		c.mu.Lock()
		c.lastEvent = eventID
		c.mu.Unlock()
	}

	var m rpcMessage
	if err := json.Unmarshal(data, &m); err != nil || m.JSONRPC != "2.0" {
		c.debug("丢弃非 JSON-RPC 消息（%d 字节）", len(data))
		return
	}

	hasID := len(m.ID) > 0 && string(m.ID) != "null"
	switch {
	case m.Method != "" && hasID:
		// Agent 反向发起的请求，必须回复，否则 Agent 会一直等
		go c.answer(m)
	case m.Method != "":
		// 通知：session/update、_codebuddy.ai/artifacts 等，不需要应答
		if c.onNotification != nil {
			c.onNotification(m.Method, m.Params)
		}
	case hasID:
		// 我们发出的请求的结果
		key := idKey(m.ID)
		c.mu.Lock()
		d := c.pending[key]
		delete(c.pending, key)
		c.mu.Unlock()
		if d != nil {
			d.resolve(m)
		}
	}
}

func idKey(raw json.RawMessage) string {
	if len(raw) > 0 && raw[0] == '"' {
		var s string
		if json.Unmarshal(raw, &s) == nil {
			return s
		}
	}
	return string(raw)
}

// answer 回复 Agent 发来的请求（acp/README.md §4.8）。
func (c *acpConn) answer(m rpcMessage) {
	var result any
	var err error
	if c.onRequest != nil {
		result, err = c.onRequest(m.Method, m.Params)
	} else {
		err = &rpcError{Code: -32601, Message: "Method not found"}
	}

	msg := map[string]any{"jsonrpc": "2.0", "id": json.RawMessage(m.ID)}
	if err != nil {
		var rpcErr *rpcError
		if errors.As(err, &rpcErr) {
			msg["error"] = rpcErr
		} else {
			msg["error"] = &rpcError{Code: -32603, Message: err.Error()}
		}
	} else {
		msg["result"] = result
	}
	raw, _ := json.Marshal(msg)

	ctx, cancel := context.WithTimeout(c.streamCtx, postTimeout)
	defer cancel()
	if err := c.postRaw(ctx, raw); err != nil {
		c.debug("回复 %s 失败：%v", m.Method, err)
	}
}

// request 发一条 JSON-RPC 请求并等结果。
func (c *acpConn) request(ctx context.Context, method string, params any) (json.RawMessage, error) {
	c.mu.Lock()
	id := c.nextID
	c.nextID++
	c.mu.Unlock()

	d := newDeferred()
	key := strconv.Itoa(id)
	c.mu.Lock()
	c.pending[key] = d
	c.mu.Unlock()

	raw, err := json.Marshal(map[string]any{
		"jsonrpc": "2.0",
		"id":      id,
		"method":  method,
		"params":  params,
	})
	if err != nil {
		return nil, err
	}
	if err := c.postRaw(ctx, raw); err != nil {
		c.mu.Lock()
		delete(c.pending, key)
		c.mu.Unlock()
		return nil, err
	}

	select {
	case m := <-d.ch:
		if m.Error != nil {
			return nil, m.Error
		}
		return m.Result, nil
	case <-ctx.Done():
		c.mu.Lock()
		delete(c.pending, key)
		c.mu.Unlock()
		return nil, ctx.Err()
	}
}

// notify 发一条 JSON-RPC 通知（没有 id，没有结果）。
func (c *acpConn) notify(ctx context.Context, method string, params any) error {
	raw, err := json.Marshal(map[string]any{"jsonrpc": "2.0", "method": method, "params": params})
	if err != nil {
		return err
	}
	return c.postRaw(ctx, raw)
}

// postRaw 发一条 POST。响应有三种形态，都要处理（acp/README.md §3.3）：
//
//	202 / 空体             结果稍后从 GET 的 SSE 流返回
//	200 text/event-stream  后台读完这条流，不阻塞
//	200 application/json   响应体就是一条 JSON-RPC 消息
func (c *acpConn) postRaw(ctx context.Context, raw []byte) error {
	h, err := c.header(ctx, false)
	if err != nil {
		return err
	}
	h.Set("Content-Type", "application/json")

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.acpURL, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header = h

	// 只限制「等到响应头」的时间。注意不能在这里 defer cancel()：
	// http.Client.Do 返回后响应体仍绑定在请求的 context 上，提前 cancel 会把还没读完的
	// SSE 响应体一起取消掉，导致 session/prompt 的结果永远读不到。
	// 所以 Streamable HTTP 的 POST 不设响应头超时，交给上层的 connectTimeout 与 ctx 控制。
	res, err := c.client.Do(req)
	if err != nil {
		return err
	}

	if res.StatusCode/100 != 2 {
		defer res.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(res.Body, 4096))
		return &acpHTTPError{
			Status:    res.StatusCode,
			Body:      string(body),
			RequestID: res.Header.Get("x-request-id"),
			retryable: res.StatusCode >= 500 || res.StatusCode == 429,
		}
	}

	switch {
	case strings.Contains(res.Header.Get("Content-Type"), "text/event-stream"):
		// 后台读完，直到流结束或整条连接关闭
		go func() {
			defer res.Body.Close()
			_ = readSSE(c.streamCtx, res.Body,
				func(ev sseEvent) { c.dispatch([]byte(ev.Data), ev.ID) },
				nil,
			)
		}()
		return nil
	case strings.Contains(res.Header.Get("Content-Type"), "json"):
		defer res.Body.Close()
		body, err := io.ReadAll(res.Body)
		if err != nil {
			return err
		}
		if len(bytes.TrimSpace(body)) > 0 {
			c.dispatch(body, "")
		}
		return nil
	default:
		defer res.Body.Close()
		body, _ := io.ReadAll(io.LimitReader(res.Body, 1<<20))
		if len(bytes.TrimSpace(body)) > 0 {
			c.dispatch(body, "")
		}
		return nil
	}
}

// close 发 DELETE 关掉连接。只关连接，会话与沙箱保留（acp/README.md §3.5）。
func (c *acpConn) close() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	connID := c.connID
	c.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), closeTimeout)
	defer cancel()
	if h, err := c.header(ctx, false); err == nil {
		req, err := http.NewRequestWithContext(ctx, http.MethodDelete, c.acpURL, nil)
		if err == nil {
			req.Header = h
			req.Header.Set("Acp-Connection-Id", connID)
			if res, err := c.client.Do(req); err == nil {
				res.Body.Close()
			}
		}
	}
	// DELETE 失败可以忽略，服务端会超时回收连接
	c.streamStop()
}

// ── 会话操作 ────────────────────────────────────────────────────────────

// turnResult 是一轮对话的结果。
type turnResult struct {
	StopReason string
	Refusal    *refusal
	Usage      *usage
	TraceID    string
	Elapsed    time.Duration
	Chunks     int
	FirstChunk time.Duration
	HadFirst   bool
	Events     map[string]int
	Text       string
	Thought    int
}

type usage struct {
	InputTokens       int    `json:"inputTokens"`
	OutputTokens      int    `json:"outputTokens"`
	CachedReadTokens  int    `json:"cachedReadTokens"`
	CachedWriteTokens int    `json:"cachedWriteTokens"`
	TotalTokens       int    `json:"totalTokens"`
	Model             string `json:"model"`
	RequestID         string `json:"requestId"`
}

// refusal 是 stopReason=refusal 时的结构化原因。
// 值是一个 JSON 字符串，可能出现 `_meta["codebuddy.ai/errorMessage"]`。
type refusal struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    struct {
		Category   string `json:"category"`
		Details    string `json:"details"`
		RequestID  string `json:"requestId"`
		StatusCode int    `json:"statusCode"`
		Source     string `json:"source"`
	} `json:"data"`
	Raw string `json:"-"`
}

// prompt 跑一轮对话。
//
// 三个容易踩的点：
//  1. 回复文本不在结果里，只能从 session/update 的 agent_message_chunk 拼（§4.3）
//  2. 结果可能从 POST 的 SSE 流回来，也可能从 GET 的长连接流回来 —— 两处都读
//  3. stopReason=refusal 时正文位可能就是服务端错误文案，不能当回答展示
func (c *acpConn) prompt(
	ctx context.Context,
	text string,
	timeout time.Duration,
	onUpdate func(sessionUpdate string, update json.RawMessage),
) (*turnResult, error) {
	if timeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, timeout)
		defer cancel()
	}

	res := &turnResult{Events: make(map[string]int)}
	start := time.Now()

	// 每轮一个 W3C trace 上下文（§5）
	traceID := randomHex(16)
	c.mu.Lock()
	c.turnHeaders = map[string]string{
		"traceparent": fmt.Sprintf("00-%s-%s-01", traceID, randomHex(8)),
		"X-Trace-Id":  traceID,
	}
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		c.turnHeaders = nil
		c.mu.Unlock()
	}()

	// 本轮的文本与事件统计：通知回调是并发来的，要加锁
	var mu sync.Mutex
	var sb strings.Builder
	var thoughtCnt int

	prevNotify := c.onNotification
	c.onNotification = func(method string, params json.RawMessage) {
		if method != "session/update" {
			if prevNotify != nil {
				prevNotify(method, params)
			}
			return
		}
		var p struct {
			Update json.RawMessage `json:"update"`
		}
		if json.Unmarshal(params, &p) != nil {
			return
		}
		var u struct {
			SessionUpdate string `json:"sessionUpdate"`
			Content       struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
		}
		if json.Unmarshal(p.Update, &u) != nil {
			return
		}

		mu.Lock()
		res.Chunks++
		res.Events[u.SessionUpdate]++
		if !res.HadFirst {
			res.HadFirst = true
			res.FirstChunk = time.Since(start)
		}
		switch u.SessionUpdate {
		case "agent_message_chunk":
			if u.Content.Type == "text" {
				sb.WriteString(u.Content.Text)
			}
		case "agent_thought_chunk":
			thoughtCnt++
		}
		mu.Unlock()

		if onUpdate != nil {
			onUpdate(u.SessionUpdate, p.Update)
		}
	}
	defer func() { c.onNotification = prevNotify }()

	// 中途取消时向服务端发 session/cancel，而不是只断开本地连接
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			// 发送期间不要关连接，否则服务端收不到取消（§4.6）
			cctx, cancel := context.WithTimeout(context.Background(), postTimeout)
			defer cancel()
			_ = c.notify(cctx, "session/cancel", map[string]any{"sessionId": c.sessionID})
		case <-done:
		}
	}()

	raw, err := c.request(ctx, "session/prompt", map[string]any{
		"sessionId": c.sessionID,
		"prompt":    []any{map[string]any{"type": "text", "text": text}},
	})
	res.Elapsed = time.Since(start)
	mu.Lock()
	res.Text = sb.String()
	res.Thought = thoughtCnt
	mu.Unlock()

	if err != nil {
		// 客户端超时取消时，服务端可能还没回结果；把已收到的文本带出去
		if ctx.Err() != nil {
			return res, fmt.Errorf("本轮超过 %s，已发送 session/cancel：%w", timeout, ctx.Err())
		}
		return res, err
	}

	var result struct {
		StopReason string          `json:"stopReason"`
		Usage      *usage          `json:"usage"`
		Meta       json.RawMessage `json:"_meta"`
	}
	if err := json.Unmarshal(raw, &result); err != nil {
		return res, fmt.Errorf("session/prompt 结果解析失败：%w", err)
	}
	if result.StopReason == "" {
		return res, errors.New("session/prompt 结果缺少 stopReason")
	}
	res.StopReason = result.StopReason
	res.Usage = result.Usage
	res.TraceID = traceID

	if result.StopReason == "refusal" {
		res.Refusal = parseRefusal(result.Meta)
	}
	return res, nil
}

// parseRefusal 解析拒绝原因。字段可能全部缺失，解析失败时把原文当描述。
func parseRefusal(meta json.RawMessage) *refusal {
	if len(meta) == 0 {
		return nil
	}
	var m map[string]json.RawMessage
	if json.Unmarshal(meta, &m) != nil {
		return nil
	}
	rawMsg, ok := m["codebuddy.ai/errorMessage"]
	if !ok {
		return nil
	}
	var s string
	if json.Unmarshal(rawMsg, &s) != nil {
		s = string(rawMsg)
	}
	r := &refusal{Raw: s}
	if err := json.Unmarshal([]byte(s), r); err != nil {
		// 不是 JSON：整段当描述
		r = &refusal{Raw: s, Message: s}
	}
	if r.Data.Details == "" {
		r.Data.Details = r.Message
	}
	return r
}

// ── Agent 反向请求的处理 ────────────────────────────────────────────────

// requestPermissionResult 是 request_permission 的「取消」应答。
// 没有人工确认能力时按用户取消处理，Agent 会结束对应工具调用、本轮继续。
func cancelPermissionResult() any {
	return map[string]any{"outcome": map[string]any{"outcome": "cancelled"}}
}

// skipQuestionResult 是 AskUserQuestion 的「跳过」应答：
// 告诉模型用户不回答、用已有信息继续，本轮继续（§4.8.1）。
func skipQuestionResult(questions []questionItem) any {
	answers := map[string]string{"_action": "skip_question"}
	for i := range questions {
		answers[fmt.Sprintf("q_%d", i)] = "未回答"
	}
	return map[string]any{"outcome": map[string]any{
		"outcome": "submitted",
		"data":    map[string]any{"answers": answers},
	}}
}

type questionItem struct {
	ID          string            `json:"id"`
	Question    string            `json:"question"`
	Header      string            `json:"header"`
	Options     []json.RawMessage `json:"options"`
	MultiSelect bool              `json:"multiSelect"`
}

// questionText 按文档的整理规则取题面：question > header > Q<序号>。
func (q questionItem) text(index int) string {
	if q.Question != "" {
		return q.Question
	}
	if q.Header != "" {
		return q.Header
	}
	return fmt.Sprintf("Q%d", index+1)
}

// optionText 依次取 label、value、description；都没有时返回空（丢弃该选项）。
func optionText(raw json.RawMessage) string {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var obj struct {
		Label       string `json:"label"`
		Value       string `json:"value"`
		Description string `json:"description"`
	}
	if json.Unmarshal(raw, &obj) == nil {
		switch {
		case obj.Label != "":
			return obj.Label
		case obj.Value != "":
			return obj.Value
		default:
			return obj.Description
		}
	}
	return ""
}

// ── 小工具 ──────────────────────────────────────────────────────────────

// randomHex 生成 n 字节的随机十六进制串（2n 个字符）。
// traceId 要求 32 位小写十六进制且不能全为 0，所以用 crypto/rand 而不是 math/rand。
func randomHex(n int) string {
	buf := make([]byte, n)
	if _, err := rand.Read(buf); err != nil {
		// 系统随机源不可用时退化为时间戳，保证 traceId 仍然非全 0
		now := time.Now().UnixNano()
		for i := range buf {
			buf[i] = byte(now >> (8 * i))
		}
	}
	return hex.EncodeToString(buf)
}

func printWrapped(text string, width int) {
	if width <= 0 {
		width = 100
	}
	line := 0
	for _, r := range text {
		if r == '\n' {
			fmt.Println()
			line = 0
			continue
		}
		if line >= width {
			fmt.Println()
			line = 0
		}
		fmt.Print(string(r))
		line++
	}
	if line > 0 {
		fmt.Println()
	}
}

func comma(n int) string {
	s := strconv.Itoa(n)
	neg := strings.HasPrefix(s, "-")
	if neg {
		s = s[1:]
	}
	var parts []string
	for len(s) > 3 {
		parts = append([]string{s[len(s)-3:]}, parts...)
		s = s[:len(s)-3]
	}
	parts = append([]string{s}, parts...)
	out := strings.Join(parts, ",")
	if neg {
		return "-" + out
	}
	return out
}

// ── 配置 ────────────────────────────────────────────────────────────────

type config struct {
	EnterpriseID string
	APIKey       string
	Endpoint     string
	AgentID      string
	SessionID    string
	Prompt       string
	Timeout      time.Duration
	Width        int
}

// loadDotEnv 读同目录的 .env，只填充「环境里还没有」的键 —— 命令行显式 set 的优先。
func loadDotEnv() {
	exe, err := os.Executable()
	if err != nil {
		return
	}
	file := filepath.Join(filepath.Dir(exe), ".env")
	raw, err := os.ReadFile(file)
	if err != nil {
		return // 没有 .env 就用环境变量
	}
	for _, line := range strings.Split(string(raw), "\n") {
		text := strings.TrimSpace(line)
		if text == "" || strings.HasPrefix(text, "#") {
			continue
		}
		at := strings.Index(text, "=")
		if at <= 0 {
			continue
		}
		key := strings.TrimSpace(text[:at])
		value := strings.TrimSpace(text[at+1:])
		if os.Getenv(key) == "" {
			_ = os.Setenv(key, value)
		}
	}
}

func loadConfig() (*config, error) {
	c := &config{
		EnterpriseID: os.Getenv("WORKBUDDY_ENTERPRISE_ID"),
		APIKey:       os.Getenv("WORKBUDDY_API_KEY"),
		Endpoint:     os.Getenv("WORKBUDDY_ENDPOINT"),
		AgentID:      os.Getenv("AGENT_ID"),
		SessionID:    os.Getenv("SESSION_ID"),
		Timeout:      defaultPromptTimeout,
		Width:        100,
	}
	if v := os.Getenv("PROMPT_TIMEOUT_SEC"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.Timeout = time.Duration(n) * time.Second
		}
	}

	// --raw / --list-only 之类的调试开关要先摘掉，免得被当成 prompt 内容
	args := make([]string, 0, len(os.Args)-1)
	for _, a := range os.Args[1:] {
		switch a {
		case "--raw", "-raw":
			debugRaw = true
		case "--list":
			listOnly = true
		default:
			args = append(args, a)
		}
	}

	c.Prompt = strings.Join(args, " ")
	if c.Prompt == "" {
		c.Prompt = "用一句话介绍你自己"
	}

	if c.EnterpriseID == "" || c.APIKey == "" {
		return nil, errors.New("缺少凭证：设置 WORKBUDDY_ENTERPRISE_ID 与 WORKBUDDY_API_KEY" +
			"（也可写进同目录 .env）")
	}
	if c.AgentID == "" {
		return nil, errors.New("缺少 AGENT_ID：指定要连接的 Agent")
	}
	return c, nil
}

// ── 主流程 ──────────────────────────────────────────────────────────────

// 调试开关：--raw 打印控制面原始 JSON，--list 只列会话不进入对话。
var (
	debugRaw             = false
	listOnly             = false
	errListOnlyNoSession = errors.New("只列模式：没有可复用的会话")
)

func main() {
	loadDotEnv()

	cfg, err := loadConfig()
	if err != nil {
		fmt.Fprintf(os.Stderr, "配置有误：%v\n", err)
		os.Exit(2)
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := run(ctx, cfg); err != nil {
		fmt.Fprintf(os.Stderr, "\n执行失败：%v\n", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, cfg *config) error {
	cp := newControlPlane(cfg.EnterpriseID, cfg.APIKey, cfg.Endpoint)
	fmt.Printf("Managed Agent Go 最小示例 —— 控制面：WorkBuddy OpenAPI（%s）\n", cfg.EnterpriseID)

	// ① 会话：有 SESSION_ID 就直接取，否则找可复用的，最后才新建
	sess, err := resolveSession(ctx, cp, cfg.AgentID, cfg.SessionID)
	if errors.Is(err, errListOnlyNoSession) {
		return nil
	}
	if err != nil {
		return err
	}
	if listOnly {
		fmt.Printf("\n【--list】只列会话，不建新会话、不进入对话。共列出上表。\n")
		return nil
	}
	fmt.Printf("\n【1/4】会话 %s（%s，来源 %s）\n", sess.SessionID, orEmpty(sess.Status), orEmpty(sess.Source))

	if len(sess.EndpointSet) == 0 {
		return fmt.Errorf("会话 %s 没有 EndpointSet，无法定位 ACP 接入点", sess.SessionID)
	}
	ep := sess.EndpointSet[0]
	for _, e := range sess.EndpointSet {
		if e.EndpointType == "PUBLIC" && e.URL != "" {
			ep = e
			break
		}
	}
	// 地址一律用服务端下发的 Url，不要自己拼域名（§2.2）
	acpURL := strings.TrimRight(ep.URL, "/") + acpPath
	fmt.Printf("      ACP 接入点 %s（%s）\n", ep.URL, ep.EndpointType)

	// ② 建连：GET → initialize → session/load
	tokens := &tokenCache{exchange: func(ctx context.Context) (tokenGrant, error) {
		data, err := cp.call(ctx, "DescribeUserAccessToken", http.MethodPost, "/user-access-token", map[string]any{})
		if err != nil {
			return tokenGrant{}, err
		}
		var g tokenGrant
		if err := json.Unmarshal(data, &g); err != nil {
			return tokenGrant{}, fmt.Errorf("解析 accessToken 失败：%w", err)
		}
		return g, nil
	}}

	conn := newACPConn(acpURL, sess.SessionID, tokens.get)
	conn.invalidateToken = tokens.invalidate
	defer conn.close()

	conn.onRequest = func(method string, params json.RawMessage) (any, error) {
		switch method {
		case "session/request_permission":
			fmt.Println("\n  [权限请求] 无人值守，按用户取消处理")
			return cancelPermissionResult(), nil
		case "_codebuddy.ai/question":
			var p struct {
				Schema struct {
					Questions []questionItem `json:"questions"`
				} `json:"schema"`
			}
			_ = json.Unmarshal(params, &p)
			fmt.Printf("\n  [提问被跳过] 模型问了 %d 个问题，直接回「跳过」：%s\n",
				len(p.Schema.Questions), firstQuestion(p.Schema.Questions))
			return skipQuestionResult(p.Schema.Questions), nil
		default:
			// fs/*、终端相关方法：initialize 时没声明这些能力
			return nil, &rpcError{Code: -32601, Message: "Method not found: " + method}
		}
	}

	fmt.Println("\n【2/4】建连（GET 长连接 → initialize → session/load）")
	connectCtx, cancelConnect := context.WithTimeout(ctx, connectTimeout+initializeTimeout)
	err = conn.open(connectCtx)
	cancelConnect()
	if err != nil {
		return err
	}
	fmt.Println("      已连接")

	// ③ 对话
	fmt.Printf("\n【3/4】对话\n\n  > %s\n\n", cfg.Prompt)
	res, err := conn.prompt(ctx, cfg.Prompt, cfg.Timeout, func(kind string, update json.RawMessage) {
		var u struct {
			SessionUpdate string `json:"sessionUpdate"`
			Content       struct {
				Type string `json:"type"`
				Text string `json:"text"`
			} `json:"content"`
			Used   int    `json:"used"`
			Size   int    `json:"size"`
			Model  string `json:"model"`
			Title  string `json:"title"`
			Kind   string `json:"kind"`
			Status string `json:"status"`
		}
		if json.Unmarshal(update, &u) != nil {
			return
		}
		switch kind {
		case "agent_message_chunk":
			if u.Content.Type == "text" {
				fmt.Print(u.Content.Text)
			}
		case "tool_call", "tool_call_update":
			name := u.Title
			if name == "" {
				name = u.Kind
			}
			if name == "" {
				name = "tool"
			}
			fmt.Printf("\n  · 工具 %s %s\n", name, u.Status)
		case "usage_update":
			if u.Size > 0 {
				fmt.Printf("\n  [水位 %s / %s]\n", comma(u.Used), comma(u.Size))
			}
		}
	})

	// ④ 用量与收尾
	fmt.Printf("\n\n【4/4】本轮统计\n")
	if res != nil {
		if ctx.Err() != nil {
			res.StopReason = "(本地超时已取消)"
		}
		printTurnStats(res)
	}
	if err != nil {
		conn.close()
		return err
	}

	fmt.Println("\n  已断开 ACP 连接（会话与沙箱保留，下次运行可复用）")
	return nil
}

func firstQuestion(qs []questionItem) string {
	if len(qs) == 0 {
		return ""
	}
	return qs[0].text(0)
}

func printTurnStats(res *turnResult) {
	fmt.Printf("      stopReason  : %s\n", res.StopReason)
	fmt.Printf("      耗时        : %.1fs", res.Elapsed.Seconds())
	if res.HadFirst {
		fmt.Printf("，首包 %dms", res.FirstChunk.Milliseconds())
	}
	fmt.Printf("，chunk %d\n", res.Chunks)

	if res.Usage != nil {
		u := res.Usage
		fmt.Printf("      usage       : 输入 %s · 输出 %s", comma(u.InputTokens), comma(u.OutputTokens))
		if u.CachedReadTokens > 0 {
			fmt.Printf(" · 缓存读 %s", comma(u.CachedReadTokens))
		}
		if u.Model != "" {
			fmt.Printf(" · 模型 %s", u.Model)
		}
		fmt.Println()
	}
	if res.TraceID != "" {
		fmt.Printf("      traceId     : %s\n", res.TraceID)
	}
	if res.Refusal != nil {
		r := res.Refusal
		fmt.Printf("      ✗ 被拒绝     : category=%s statusCode=%d source=%s\n", r.Data.Category, r.Data.StatusCode, r.Data.Source)
		if r.Data.Details != "" {
			fmt.Printf("        details   : %s\n", r.Data.Details)
		}
		if r.Data.RequestID != "" {
			fmt.Printf("        requestId : %s\n", r.Data.RequestID)
		}
	}

	// 事件分布，便于判断这轮为什么慢（首包延迟常见于大量 agent_thought_chunk）
	if len(res.Events) > 0 {
		keys := make([]string, 0, len(res.Events))
		for k := range res.Events {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		var parts []string
		for _, k := range keys {
			parts = append(parts, fmt.Sprintf("%s=%d", k, res.Events[k]))
		}
		fmt.Printf("      事件分布    : %s\n", strings.Join(parts, " "))
	}
}

// resolveSession 拿一个可复用的会话。
//
// CreateAgentSession 不是幂等的，每次调用都拉起一个真实沙箱并计费，
// 而且服务端没有销毁接口、没有空闲回收。所以复用条件要尽量收紧：
//
//	① 指定了 SESSION_ID → 直接取详情
//	② 否则列会话（只挑 IDLE/ACTIVE 的候选）→ 逐个取详情，第一个拿到端点的复用
//	③ 都没有才新建
//
// 关键点：DescribeAgentSessionList 返回的会话对象里【没有 EndpointSet】，
// 只有 SessionId/Status/Source/SessionName 这些列表字段。所以不能像最初那样
// 用 len(EndpointSet) > 0 过滤列表，那样永远筛不出东西、每次都新建。
// 端点必须靠 DescribeAgentSession 逐个补。
func resolveSession(ctx context.Context, cp *controlPlane, agentID, sessionID string) (*sessionInfo, error) {
	if sessionID != "" {
		s, err := describeSession(ctx, cp, agentID, sessionID)
		if err != nil {
			return nil, err
		}
		fmt.Printf("\n【0/4】使用指定会话 %s（%s）\n", s.SessionID, orEmpty(s.Status))
		return s, nil
	}

	items, err := listSessions(ctx, cp, agentID)
	if err != nil {
		return nil, err
	}

	fmt.Printf("\n【0/4】会话列表：%d 条\n", len(items))
	for i := range items {
		s := &items[i]
		fmt.Printf("      - %s  status=%-8s source=%-6s %s\n",
			s.SessionID, orEmpty(s.Status), orEmpty(s.Source), s.Name)
	}

	// 只对 IDLE/ACTIVE 的候选去取详情，找第一个能拿到端点的
	candidates := 0
	for i := range items {
		s := &items[i]
		if s.Status != "IDLE" && s.Status != "ACTIVE" {
			continue
		}
		candidates++
		if listOnly {
			continue // 只列模式：不逐个取详情，避免触发沙箱唤醒
		}
		full, err := describeSession(ctx, cp, agentID, s.SessionID)
		if err != nil {
			fmt.Printf("      ! 取详情失败 %s：%v\n", s.SessionID, err)
			continue
		}
		if hasEndpoint(full.EndpointSet) {
			fmt.Printf("\n【0/4】复用已有会话 %s（%s）\n", full.SessionID, orEmpty(full.Status))
			return full, nil
		}
		fmt.Printf("      ! 会话 %s 详情里也没有端点，跳过\n", full.SessionID)
	}

	if listOnly {
		fmt.Printf("\n【--list】共 %d 条会话，其中 IDLE/ACTIVE 候选 %d 条。只列模式不新建。\n",
			len(items), candidates)
		return nil, errListOnlyNoSession
	}

	fmt.Printf("\n      没有可复用会话（候选 %d 条），将新建。\n", candidates)
	return createSession(ctx, cp, agentID)
}

// listSessions 列该 Agent 下全部会话。顶层与元素字段名 camelCase / PascalCase 都兼容。
func listSessions(ctx context.Context, cp *controlPlane, agentID string) ([]sessionInfo, error) {
	listPath := "/sessions?pageSize=100&AgentId=" + url.QueryEscape(agentID)
	data, err := cp.call(ctx, "DescribeAgentSessionList", http.MethodGet, listPath, nil)
	if err != nil {
		return nil, err
	}
	if debugRaw {
		fmt.Printf("\n[raw] DescribeAgentSessionList %s\n%s\n", listPath, indentJSON(data))
	}
	var list struct {
		A []sessionInfo `json:"SessionSet"`
		B []sessionInfo `json:"sessionSet"`
	}
	if err := json.Unmarshal(data, &list); err != nil {
		return nil, fmt.Errorf("解析会话列表失败：%w", err)
	}
	items := list.A
	if len(items) == 0 {
		items = list.B
	}
	for i := range items {
		items[i].norm()
	}
	return items, nil
}

// describeSession 取单个会话详情 —— EndpointSet 只有这个接口才给。
func describeSession(ctx context.Context, cp *controlPlane, agentID, sessionID string) (*sessionInfo, error) {
	path := fmt.Sprintf("/agents/%s/sessions/%s", url.PathEscape(agentID), url.PathEscape(sessionID))
	data, err := cp.call(ctx, "DescribeAgentSession", http.MethodGet, path, nil)
	if err != nil {
		return nil, err
	}
	if debugRaw {
		fmt.Printf("\n[raw] DescribeAgentSession %s\n%s\n", path, indentJSON(data))
	}
	var s sessionInfo
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("解析会话信息失败：%w", err)
	}
	s.norm()
	for j := range s.EndpointSet {
		s.EndpointSet[j].norm()
	}
	return &s, nil
}

// createSession 新建会话。这是会产生沙箱和计费的动作，调用前务必确认真的需要。
func createSession(ctx context.Context, cp *controlPlane, agentID string) (*sessionInfo, error) {
	createPath := fmt.Sprintf("/agents/%s/sessions", url.PathEscape(agentID))
	data, err := cp.call(ctx, "CreateAgentSession", http.MethodPost, createPath,
		map[string]any{"AgentId": agentID})
	if err != nil {
		return nil, err
	}
	if debugRaw {
		fmt.Printf("\n[raw] CreateAgentSession %s\n%s\n", createPath, indentJSON(data))
	}
	var s sessionInfo
	if err := json.Unmarshal(data, &s); err != nil {
		return nil, fmt.Errorf("解析新建会话结果失败：%w", err)
	}
	s.norm()
	if s.SessionID == "" {
		return nil, errors.New("CreateAgentSession 没有返回 SessionId")
	}
	fmt.Printf("\n【0/4】新建会话 %s\n", s.SessionID)
	fmt.Println("      ⚠️ 这是真实沙箱，不会因空闲回收；下次运行会复用它")

	// 新建的返回体一般不含端点，补一次详情
	if !hasEndpoint(s.EndpointSet) {
		if full, err := describeSession(ctx, cp, agentID, s.SessionID); err == nil {
			s = *full
		}
	}
	return &s, nil
}

func hasEndpoint(items []endpointItem) bool {
	for _, e := range items {
		if e.URL != "" {
			return true
		}
	}
	return false
}

// indentJSON 只用于 --raw 调试输出，缩进失败时原样返回。
func indentJSON(data []byte) string {
	var buf bytes.Buffer
	if err := json.Indent(&buf, data, "", "  "); err != nil {
		return string(data)
	}
	return buf.String()
}

func orEmpty(v string) string {
	if v == "" {
		return "-"
	}
	return v
}
