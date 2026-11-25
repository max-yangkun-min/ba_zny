package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/ba/internal/accesslog"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const (
	browserWSPath      = "/api/browser/ws"
	browserCommandPath = "/api/browser/command"
	browserStatusPath  = "/api/browser/status"
	browserClientsPath = "/api/browser/clients"
)

type browserClientKey struct{ user, id string }

type browserClient struct {
	browserClientKey
	conn        *websocket.Conn
	writeMu     sync.Mutex
	connectedAt time.Time
	buildID     *string
}

func (c *browserClient) send(message any) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.write(message)
}

func (c *browserClient) write(message any) error {
	_ = c.conn.SetWriteDeadline(time.Now().Add(5 * time.Second))
	if err := c.conn.WriteJSON(message); err != nil {
		_ = c.conn.Close()
		return err
	}
	return nil
}

type browserSession struct{ user, id string }
type browserTab struct {
	browserClientKey
	id int
}

type browserBinding struct {
	SessionID string  `json:"session_id"`
	TabID     *int    `json:"tab_id"`
	URL       *string `json:"url"`
	Title     *string `json:"title"`
}

type browserResult struct {
	OK    bool            `json:"ok"`
	Data  json.RawMessage `json:"data"`
	Error json.RawMessage `json:"error"`
	Code  string          `json:"code"`
}

type browserCommandError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

func (e *browserCommandError) status() int {
	switch e.Code {
	case "extension_offline", "session_unavailable":
		return http.StatusServiceUnavailable
	case "command_timeout":
		return http.StatusGatewayTimeout
	case "tab_owned_by_other":
		return http.StatusForbidden
	case "no_bound_tab", "stopped_by_user", "tab_closed", "binding_changed", "open_binding_failed":
		return http.StatusConflict
	default:
		return http.StatusInternalServerError
	}
}

var (
	browserOffline            = &browserCommandError{"extension_offline", "用户的浏览器插件未连接。请提示用户安装 Blade 浏览器插件并在插件中填入 API key 连接。"}
	browserUnbound            = &browserCommandError{"no_bound_tab", "当前会话没有绑定的浏览器页面。先用 open 打开新页面，或请用户在插件中把页面指派给本会话。"}
	browserChanged            = &browserCommandError{"binding_changed", "绑定已变更：该会话的页面被新的 open 或用户指派接管。"}
	browserStopped            = &browserCommandError{"stopped_by_user", "用户已停止智能体对该页面的控制。"}
	browserClosed             = &browserCommandError{"tab_closed", "绑定的页面已被关闭。可用 open 重新打开页面。"}
	browserTimeout            = &browserCommandError{"command_timeout", "浏览器插件 25 秒内未返回结果。页面可能卡住，可用 screenshot 查看状态。"}
	browserSessionUnavailable = &browserCommandError{"session_unavailable", "暂时无法查询会话，请稍后重试。"}
)

type browserReply struct {
	result browserResult
	err    *browserCommandError
}

type browserPending struct {
	client  *browserClient
	session browserSession
	reply   chan browserReply
}

type browserChannel struct {
	ctx            context.Context
	db             *sql.DB
	authenticate   func(context.Context, string) (string, string, error)
	authTimeout    time.Duration
	commandTimeout time.Duration

	mu       sync.Mutex
	clients  map[browserClientKey]*browserClient
	bindings map[browserSession]browserTab
	tabs     map[browserTab]browserBinding
	pending  map[string]browserPending
}

func newBrowserChannel(ctx context.Context, db *sql.DB, authenticate func(context.Context, string) (string, string, error)) *browserChannel {
	return &browserChannel{
		ctx: ctx, db: db, authenticate: authenticate, authTimeout: 10 * time.Second, commandTimeout: 25 * time.Second,
		clients: make(map[browserClientKey]*browserClient), bindings: make(map[browserSession]browserTab),
		tabs: make(map[browserTab]browserBinding), pending: make(map[string]browserPending),
	}
}

// The plugin authenticates with a PAT in the first frame. It does not use
// the HTTP cookie, delegated credentials or the REST license/admission chain.
func (c *localAuthChain) browserIdentity(ctx context.Context, token string) (string, string, error) {
	if !strings.HasPrefix(token, bladeauth.PATPrefix) {
		return "", "", auth.ErrUnauthorized
	}
	ctx, cancel := context.WithTimeout(ctx, auth.AuthenticationBudget)
	defer cancel()
	keyID, err := c.checkLocalRevocation(ctx, token)
	if err != nil {
		return "", "", err
	}
	verified, err := c.verifier.Verify(ctx, auth.Credential{Token: token, Source: auth.BearerSource})
	if err != nil {
		return "", "", err
	}
	user, err := c.users.Resolve(ctx, identityFromClaims(verified.Claims))
	if err != nil {
		return "", "", userResolutionError(err)
	}
	accesslog.SetIdentity(ctx, user.ID, "first_frame")
	if keyID != "" {
		if err := c.users.TouchLastUsed(ctx, map[string]time.Time{keyID: time.Now()}); err != nil {
			slog.Warn("could not record browser API key use", "error", err)
		}
	}
	return user.ID, firstNonEmpty(user.Username, user.ID), nil
}

var browserUpgrader = websocket.Upgrader{
	// Chrome extensions send their own origin. The first-frame PAT is the
	// credential and the handshake does not use ambient cookies.
	CheckOrigin: func(*http.Request) bool { return true },
}

func (b *browserChannel) websocket(w http.ResponseWriter, r *http.Request) {
	conn, err := browserUpgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	defer conn.Close()
	conn.SetReadLimit(16 << 20)
	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(b.ctx, func() {
		cancel()
		_ = conn.Close()
	})
	defer stop()

	closeWith := func(code int, reason string) {
		_ = conn.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	}
	var first struct {
		Type     string          `json:"type"`
		Token    json.RawMessage `json:"token"`
		ClientID json.RawMessage `json:"client_id"`
		BuildID  json.RawMessage `json:"build_id"`
	}
	_ = conn.SetReadDeadline(time.Now().Add(b.authTimeout))
	err = conn.ReadJSON(&first)
	var closed *websocket.CloseError
	if errors.As(err, &closed) {
		return
	}
	if err != nil || first.Type != "auth" {
		closeWith(websocket.ClosePolicyViolation, "auth required")
		return
	}

	var token string
	if json.Unmarshal(first.Token, &token) != nil || token == "" {
		closeWith(websocket.ClosePolicyViolation, "invalid api key")
		return
	}
	userID, username, err := b.authenticate(ctx, token)
	if err != nil {
		var upstream *auth.UpstreamError
		if errors.As(err, &upstream) && (upstream.Status == 429 || upstream.Status >= 500) {
			closeWith(websocket.CloseTryAgainLater, "authentication refresh is busy; retry later")
		} else {
			closeWith(websocket.ClosePolicyViolation, "invalid api key")
		}
		return
	}
	var id string
	if json.Unmarshal(first.ClientID, &id) != nil || id == "" {
		closeWith(websocket.ClosePolicyViolation, "client_id required")
		return
	}
	var buildID *string
	_ = json.Unmarshal(first.BuildID, &buildID)
	client := &browserClient{browserClientKey: browserClientKey{userID, id}, conn: conn, connectedAt: time.Now().UTC(), buildID: buildID}

	// Publish the connection before auth_ok can be observed, keeping execute
	// messages behind auth_ok on the wire.
	client.writeMu.Lock()
	b.mu.Lock()
	if old := b.clients[client.browserClientKey]; old != nil {
		b.failPending(func(p browserPending) bool { return p.client == old }, browserOffline)
	}
	b.clients[client.browserClientKey] = client
	b.mu.Unlock()
	defer b.unregister(client)
	err = client.write(map[string]string{"type": "auth_ok", "user": username, "user_id": userID})
	client.writeMu.Unlock()
	if err != nil {
		return
	}

	_ = conn.SetReadDeadline(time.Time{})
	for {
		var message json.RawMessage
		if err := conn.ReadJSON(&message); err != nil {
			return
		}
		b.dispatch(ctx, client, message)
	}
}

func (b *browserChannel) unregister(client *browserClient) {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.clients[client.browserClientKey] != client {
		return
	}
	delete(b.clients, client.browserClientKey)
	b.failPending(func(p browserPending) bool { return p.client == client }, browserOffline)
	for tab, binding := range b.tabs {
		if tab.browserClientKey == client.browserClientKey {
			delete(b.bindings, browserSession{client.user, binding.SessionID})
			delete(b.tabs, tab)
		}
	}
}

func (b *browserChannel) failPending(matches func(browserPending) bool, err *browserCommandError) {
	for id, pending := range b.pending {
		if matches(pending) {
			delete(b.pending, id)
			pending.reply <- browserReply{err: err}
		}
	}
}

func (b *browserChannel) sessionStatus(ctx context.Context, user, session string) int {
	ctx, cancel := context.WithTimeout(ctx, auth.AuthenticationBudget)
	defer cancel()
	var owner sql.NullString
	err := b.db.QueryRowContext(ctx, "SELECT user_id FROM sessions WHERE id = $1", session).Scan(&owner)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return http.StatusNotFound
	case errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded):
		return http.StatusGatewayTimeout
	case err != nil:
		slog.Warn("browser channel session lookup failed", "error", err)
		return http.StatusServiceUnavailable
	case !owner.Valid || owner.String != user:
		return http.StatusForbidden
	default:
		return http.StatusOK
	}
}

func (b *browserChannel) dispatch(ctx context.Context, client *browserClient, raw json.RawMessage) {
	var message struct {
		Type string `json:"type"`
		ID   string `json:"id"`
		browserBinding
		browserResult
		Bindings []json.RawMessage `json:"bindings"`
	}
	if json.Unmarshal(raw, &message) != nil {
		return
	}
	switch message.Type {
	case "ping":
		_ = client.send(map[string]string{"type": "pong"})
	case "bind", "register":
		items := message.Bindings
		if message.Type == "bind" {
			items = []json.RawMessage{raw}
		}
		for _, item := range items {
			if ctx.Err() != nil {
				return
			}
			var binding browserBinding
			if json.Unmarshal(item, &binding) == nil && binding.TabID != nil && binding.SessionID != "" &&
				b.sessionStatus(ctx, client.user, binding.SessionID) == http.StatusOK {
				if err := b.bind(client, binding); err != nil {
					return
				}
			}
		}
	case "unbind", "tab_closed":
		if message.TabID == nil {
			return
		}
		b.mu.Lock()
		tab := browserTab{client.browserClientKey, *message.TabID}
		if binding, ok := b.tabs[tab]; ok && b.clients[client.browserClientKey] == client {
			session := browserSession{client.user, binding.SessionID}
			delete(b.bindings, session)
			delete(b.tabs, tab)
			err := browserStopped
			if message.Type == "tab_closed" {
				err = browserClosed
			}
			b.failPending(func(p browserPending) bool { return p.session == session }, err)
		}
		b.mu.Unlock()
	case "result":
		b.mu.Lock()
		if pending, ok := b.pending[message.ID]; ok && pending.client == client {
			delete(b.pending, message.ID)
			if len(message.Data) == 0 || bytes.Equal(message.Data, []byte("null")) {
				message.Data = json.RawMessage("{}")
			}
			pending.reply <- browserReply{result: message.browserResult}
		}
		b.mu.Unlock()
	}
}

func (b *browserChannel) bind(client *browserClient, binding browserBinding) error {
	session := browserSession{client.user, binding.SessionID}
	tab := browserTab{client.browserClientKey, *binding.TabID}

	b.mu.Lock()
	if b.clients[client.browserClientKey] != client {
		b.mu.Unlock()
		return errors.New("browser client disconnected before binding")
	}
	var displaced *browserClient
	oldTab, alreadyBound := b.bindings[session]
	if alreadyBound && oldTab != tab {
		delete(b.tabs, oldTab)
		b.failPending(func(p browserPending) bool { return p.session == session }, browserChanged)
		displaced = b.clients[oldTab.browserClientKey]
	}
	if previous, ok := b.tabs[tab]; ok && previous.SessionID != binding.SessionID {
		delete(b.bindings, browserSession{client.user, previous.SessionID})
	}
	b.bindings[session] = tab
	b.tabs[tab] = binding
	b.mu.Unlock()

	if displaced != nil {
		_ = displaced.send(map[string]any{"type": "unbound", "tab_id": oldTab.id})
	}
	return client.send(map[string]any{"type": "bound", "tab_id": tab.id, "session_id": binding.SessionID})
}

func (b *browserChannel) writeSessionFailure(w http.ResponseWriter, r *http.Request, user, session string) bool {
	status := b.sessionStatus(r.Context(), user, session)
	switch status {
	case http.StatusOK:
		return false
	case http.StatusForbidden:
		writeDetailError(w, status, "Access denied")
	case http.StatusNotFound:
		writeDetailError(w, status, "Session not found")
	default:
		writeJSON(w, status, map[string]any{"detail": browserSessionUnavailable})
	}
	return true
}

type browserClientStatus struct {
	ID          string  `json:"client_id"`
	ConnectedAt string  `json:"connected_at"`
	BuildID     *string `json:"build_id"`
}

func (b *browserChannel) status(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	sessionIDs := r.URL.Query()["session_id"]
	session := browserSession{user: user}
	withBinding := strings.TrimRight(r.URL.Path, "/") == browserStatusPath
	if withBinding {
		if len(sessionIDs) == 0 {
			writeBrowserValidation(w, "query", "session_id", "missing", "Field required", nil)
			return
		}
		session.id = sessionIDs[len(sessionIDs)-1]
		if b.writeSessionFailure(w, r, user, session.id) {
			return
		}
	}

	b.mu.Lock()
	clients := make([]browserClientStatus, 0)
	for _, client := range b.clients {
		if client.user == user {
			clients = append(clients, browserClientStatus{client.id, client.connectedAt.Format("2006-01-02T15:04:05.000000+00:00"), client.buildID})
		}
	}
	status := map[string]any{"online": len(clients) > 0, "clients": clients}
	if withBinding {
		status["bound_tab"] = nil
		if tab, ok := b.bindings[session]; ok {
			binding := b.tabs[tab]
			status["bound_tab"] = map[string]any{"tab_id": tab.id, "client_id": tab.browserClientKey.id, "url": binding.URL, "title": binding.Title}
		}
	}
	b.mu.Unlock()
	writeJSON(w, http.StatusOK, status)
}

func writeBrowserValidation(w http.ResponseWriter, location, field, kind, message string, input any) {
	loc := []string{location}
	if field != "" {
		loc = append(loc, field)
	}
	writeJSON(w, http.StatusUnprocessableEntity, map[string]any{"detail": []any{
		map[string]any{"loc": loc, "type": kind, "msg": message, "input": input},
	}})
}

func (b *browserChannel) command(w http.ResponseWriter, r *http.Request) {
	user, _ := auth.UserIDFromContext(r.Context())
	var body map[string]json.RawMessage
	if json.NewDecoder(r.Body).Decode(&body) != nil || body == nil {
		writeBrowserValidation(w, "body", "", "model_attributes_type", "Input should be a valid dictionary or object to extract fields from", nil)
		return
	}
	var sessionID, action string
	for _, field := range []struct {
		name  string
		value *string
	}{{"session_id", &sessionID}, {"action", &action}} {
		raw, ok := body[field.name]
		if !ok {
			writeBrowserValidation(w, "body", field.name, "missing", "Field required", body)
			return
		}
		if json.Unmarshal(raw, field.value) != nil || bytes.Equal(raw, []byte("null")) {
			writeBrowserValidation(w, "body", field.name, "string_type", "Input should be a valid string", raw)
			return
		}
	}
	args := map[string]json.RawMessage{}
	if raw, ok := body["args"]; ok && (json.Unmarshal(raw, &args) != nil || args == nil) {
		writeBrowserValidation(w, "body", "args", "dict_type", "Input should be a valid dictionary", raw)
		return
	}
	switch action {
	case "open", "navigate", "screenshot", "intent", "read", "click", "drag", "evaluate", "select", "fill", "upload", "choose", "type", "key", "scroll":
	default:
		writeDetailError(w, http.StatusUnprocessableEntity, "未知操作: "+action)
		return
	}
	if b.writeSessionFailure(w, r, user, sessionID) {
		return
	}
	result, err := b.execute(r.Context(), browserSession{user, sessionID}, action, args)
	if err != nil {
		writeJSON(w, err.status(), map[string]any{"detail": err})
		return
	}
	writeJSON(w, http.StatusOK, result)
}

func (b *browserChannel) execute(ctx context.Context, session browserSession, action string, args map[string]json.RawMessage) (browserResult, *browserCommandError) {
	ctx, cancel := context.WithTimeout(ctx, b.commandTimeout)
	defer cancel()
	b.mu.Lock()
	tab, bound := b.bindings[session]
	var client *browserClient
	if bound {
		client = b.clients[tab.browserClientKey]
	} else {
		for _, candidate := range b.clients {
			if candidate.user == session.user && (client == nil || candidate.connectedAt.After(client.connectedAt)) {
				client = candidate
			}
		}
	}
	switch {
	case client == nil:
		b.mu.Unlock()
		return browserResult{}, browserOffline
	case !bound && action != "open":
		b.mu.Unlock()
		return browserResult{}, browserUnbound
	}
	id := strings.ReplaceAll(uuid.NewString(), "-", "")
	reply := make(chan browserReply, 1)
	b.pending[id] = browserPending{client, session, reply}
	b.mu.Unlock()

	defer func() {
		b.mu.Lock()
		delete(b.pending, id)
		b.mu.Unlock()
	}()
	message := map[string]any{"type": "execute", "id": id, "action": action, "args": args}
	if bound {
		message["tab_id"] = tab.id
	}
	client.writeMu.Lock()
	b.mu.Lock()
	_, pending := b.pending[id]
	b.mu.Unlock()
	var sendErr error
	if pending && ctx.Err() == nil {
		sendErr = client.write(message)
	}
	client.writeMu.Unlock()
	if sendErr != nil {
		b.unregister(client)
		return browserResult{}, browserOffline
	}
	select {
	case outcome := <-reply:
		if ctx.Err() != nil {
			return browserResult{}, browserTimeout
		}
		if action == "open" && outcome.result.OK {
			var binding browserBinding
			if json.Unmarshal(outcome.result.Data, &binding) != nil || binding.TabID == nil {
				return outcome.result, &browserCommandError{"open_binding_failed", "页面已打开，但浏览器插件未返回可用于绑定的页面标识。"}
			}
			binding.SessionID = session.id
			if binding.URL == nil || *binding.URL == "" {
				binding.URL = nil
				if url, ok := args["url"]; ok {
					_ = json.Unmarshal(url, &binding.URL)
				}
			}
			if err := b.bind(client, binding); err != nil {
				b.unregister(client)
				return outcome.result, &browserCommandError{"open_binding_failed", "页面已打开，但浏览器插件连接中断，未能绑定页面。"}
			}
		}
		return outcome.result, outcome.err
	case <-ctx.Done():
		return browserResult{}, browserTimeout
	}
}
