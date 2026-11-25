package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
)

const browserTestPAT = bladeauth.PATPrefix + "browser-test"
const browserOtherPAT = bladeauth.PATPrefix + "browser-other"

type browserTestVerifier struct{}

func (browserTestVerifier) Verify(_ context.Context, credential auth.Credential) (*auth.VerifiedCredential, error) {
	switch credential.Token {
	case browserTestPAT, browserOtherPAT:
		return &auth.VerifiedCredential{Credential: credential, Claims: claimsFor(credential.Token), Kind: "pat"}, nil
	case bladeauth.PATPrefix + "busy":
		return nil, &auth.UpstreamError{Status: http.StatusTooManyRequests}
	default:
		return nil, auth.ErrUnauthorized
	}
}

type browserChannelFixture struct {
	server  *httptest.Server
	handler http.Handler
	channel *browserChannel
	owner   string
	other   string
}

func newBrowserChannelFixture(t *testing.T, authTimeout, commandTimeout time.Duration) browserChannelFixture {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	chain, store := newTestChain(t, browserTestVerifier{}, nil)
	owner, _, err := chain.browserIdentity(ctx, browserTestPAT)
	if err != nil {
		t.Fatal(err)
	}
	other, _, err := chain.browserIdentity(ctx, browserOtherPAT)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT)`); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`INSERT INTO sessions VALUES ('owned',$1),('second',$1),('foreign',$2)`, owner, other); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec(`INSERT INTO user_api_keys(id,user_id,key_hash,revoked_at,last_used_at) VALUES ('browser-key',$1,$2,NULL,NULL)`, owner, fmt.Sprintf("%x", sha256.Sum256([]byte(browserTestPAT)))); err != nil {
		t.Fatal(err)
	}

	channel := newBrowserChannel(ctx, store.DB, chain.browserIdentity)
	channel.authTimeout = authTimeout
	channel.commandTimeout = commandTimeout
	client := auth.NewClient(chain)
	table := cloneRoutes(routes)
	for i := range table {
		switch table[i].path {
		case browserWSPath:
			table[i].handler = http.HandlerFunc(channel.websocket)
		case browserCommandPath:
			table[i].handler = auth.RequireAuthenticated(client, http.HandlerFunc(channel.command))
		case browserStatusPath, browserClientsPath:
			table[i].handler = auth.RequireAuthenticated(client, http.HandlerFunc(channel.status))
		}
	}
	handler := routerWithRoutes(table, nil)
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return browserChannelFixture{server, handler, channel, owner, other}
}

func (f browserChannelFixture) dial(t *testing.T) *websocket.Conn {
	t.Helper()
	header := http.Header{"Origin": {"chrome-extension://fixture"}, "Authorization": {"Bearer " + browserTestPAT}}
	ws, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(f.server.URL, "http")+browserWSPath, header)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ws.Close() })
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	return ws
}

func (f browserChannelFixture) connect(t *testing.T, token, user, clientID, build string) *websocket.Conn {
	t.Helper()
	ws := f.dial(t)
	sendBrowserFrame(t, ws, map[string]any{"type": "auth", "token": token, "client_id": clientID, "build_id": build})
	frame := readBrowserFrame(t, ws, "auth_ok")
	if frame["user_id"] != user || frame["user"] != token {
		t.Fatalf("unexpected identity: %v", frame)
	}
	return ws
}

func sendBrowserFrame(t *testing.T, ws *websocket.Conn, value any) {
	t.Helper()
	if err := ws.WriteJSON(value); err != nil {
		t.Fatal(err)
	}
}

func readBrowserFrame(t *testing.T, ws *websocket.Conn, typ string) map[string]any {
	t.Helper()
	var frame map[string]any
	if err := ws.ReadJSON(&frame); err != nil {
		t.Fatalf("reading %s: %v", typ, err)
	}
	if frame["type"] != typ {
		t.Fatalf("want frame %s, got %v", typ, frame)
	}
	return frame
}

func browserBarrier(t *testing.T, ws *websocket.Conn) {
	t.Helper()
	sendBrowserFrame(t, ws, map[string]string{"type": "ping"})
	readBrowserFrame(t, ws, "pong")
}

func (f browserChannelFixture) request(token, method, path, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	res := httptest.NewRecorder()
	f.handler.ServeHTTP(res, req)
	return res
}

func (f browserChannelFixture) command(action, session string) <-chan *httptest.ResponseRecorder {
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		result <- f.request(browserTestPAT, http.MethodPost, browserCommandPath, fmt.Sprintf(`{"session_id":%q,"action":%q}`, session, action))
	}()
	return result
}

func browserChannelResponse(t *testing.T, res *httptest.ResponseRecorder, status int) map[string]any {
	t.Helper()
	if res.Code != status {
		t.Fatalf("HTTP %d, expected %d: %s", res.Code, status, res.Body)
	}
	var body map[string]any
	if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	return body
}

func browserError(t *testing.T, res *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	body := browserChannelResponse(t, res, status)
	detail, _ := body["detail"].(map[string]any)
	if detail["code"] != code || detail["message"] == "" || detail["message"] == nil {
		t.Fatalf("want browser error %s: %v", code, body)
	}
}

func TestBrowserChannelFirstFrame(t *testing.T) {
	fixture := newBrowserChannelFixture(t, 250*time.Millisecond, time.Second)
	for _, test := range []struct {
		name, frame, reason string
		code                int
	}{
		{"missing", "", "auth required", 1008},
		{"wrong message", `{"type":"ping"}`, "auth required", 1008},
		{"bad key", `{"type":"auth","token":"bad","client_id":"test"}`, "invalid api key", 1008},
		{"busy", `{"type":"auth","token":"sk-blade-v3-busy","client_id":"test"}`, "authentication refresh is busy; retry later", 1013},
		{"missing client id", `{"type":"auth","token":"sk-blade-v3-browser-other"}`, "client_id required", 1008},
	} {
		t.Run(test.name, func(t *testing.T) {
			ws := fixture.dial(t)
			if test.frame != "" {
				if err := ws.WriteMessage(websocket.TextMessage, []byte(test.frame)); err != nil {
					t.Fatal(err)
				}
			}
			_, _, err := ws.ReadMessage()
			closeErr, ok := err.(*websocket.CloseError)
			if !ok || closeErr.Code != test.code || closeErr.Text != test.reason {
				t.Fatalf("close = %v, want %d %s", err, test.code, test.reason)
			}
		})
	}

	fixture.connect(t, browserTestPAT, fixture.owner, "test", "abcd")
	var lastUsed *string
	if err := fixture.channel.db.QueryRow(`SELECT last_used_at FROM user_api_keys WHERE id='browser-key'`).Scan(&lastUsed); err != nil || lastUsed == nil {
		t.Fatalf("last_used_at = %v, err = %v", lastUsed, err)
	}
	if _, err := fixture.channel.db.Exec(`UPDATE user_api_keys SET revoked_at='now' WHERE id='browser-key'`); err != nil {
		t.Fatal(err)
	}
	revoked := fixture.dial(t)
	sendBrowserFrame(t, revoked, map[string]string{"type": "auth", "token": browserTestPAT, "client_id": "test"})
	if _, _, err := revoked.ReadMessage(); !websocket.IsCloseError(err, websocket.ClosePolicyViolation) {
		t.Fatalf("revoked key: %v", err)
	}
}

func TestBrowserChannelBindingsAndCommandRouting(t *testing.T) {
	fixture := newBrowserChannelFixture(t, time.Second, 3*time.Second)
	browserError(t, <-fixture.command("read", "owned"), 503, "extension_offline")

	first := fixture.connect(t, browserTestPAT, fixture.owner, "same", "first")
	latest := fixture.connect(t, browserTestPAT, fixture.owner, "latest", "second")
	foreign := fixture.connect(t, browserOtherPAT, fixture.other, "same", "third")

	clients := browserChannelResponse(t, fixture.request(browserTestPAT, "GET", browserClientsPath, ""), 200)
	if clients["online"] != true || len(clients["clients"].([]any)) != 2 || clients["bound_tab"] != nil {
		t.Fatalf("unexpected clients: %v", clients)
	}
	otherClients := browserChannelResponse(t, fixture.request(browserOtherPAT, "GET", browserClientsPath, ""), 200)["clients"].([]any)
	if len(otherClients) != 1 || otherClients[0].(map[string]any)["build_id"] != "third" {
		t.Fatalf("unexpected other clients: %v", otherClients)
	}
	browserError(t, <-fixture.command("read", "owned"), 409, "no_bound_tab")
	browserChannelResponse(t, <-fixture.command("read", "foreign"), 403)
	browserChannelResponse(t, <-fixture.command("read", "missing"), 404)
	browserChannelResponse(t, <-fixture.command("unknown", "owned"), 422)
	browserChannelResponse(t, fixture.request(browserTestPAT, "GET", browserStatusPath+"?session_id=foreign", ""), 403)

	sendBrowserFrame(t, first, map[string]any{"type": "bind", "tab_id": 6, "session_id": "foreign"})
	browserBarrier(t, first) // no bound frame
	sendBrowserFrame(t, foreign, map[string]any{"type": "register", "bindings": []any{
		map[string]any{"tab_id": 6, "session_id": "owned"},
		map[string]any{"tab_id": 6, "session_id": "foreign"},
	}})
	if frame := readBrowserFrame(t, foreign, "bound"); frame["session_id"] != "foreign" {
		t.Fatalf("register accepted foreign session: %v", frame)
	}
	browserBarrier(t, foreign)

	incompleteOpen := fixture.command("open", "owned")
	incomplete := readBrowserFrame(t, latest, "execute")
	sendBrowserFrame(t, latest, map[string]any{"type": "result", "id": incomplete["id"], "ok": true, "data": map[string]any{"title": "Opened"}})
	body := browserChannelResponse(t, <-incompleteOpen, http.StatusConflict)
	detail, _ := body["detail"].(map[string]any)
	message, _ := detail["message"].(string)
	if detail["code"] != "open_binding_failed" || !strings.Contains(message, "页面已打开") {
		t.Fatalf("missing partial success detail: %v", body)
	}

	opened := fixture.command("open", "owned")
	execute := readBrowserFrame(t, latest, "execute")
	if execute["action"] != "open" || execute["tab_id"] != nil {
		t.Fatalf("unbound open = %v", execute)
	}
	sendBrowserFrame(t, latest, map[string]any{"type": "result", "id": execute["id"], "ok": true, "data": map[string]any{"tab_id": 6, "title": "Opening"}})
	readBrowserFrame(t, latest, "bound")
	browserChannelResponse(t, <-opened, 200)

	// A later open inherits the bound tab even when another client connects.
	fixture.connect(t, browserTestPAT, fixture.owner, "newer", "")
	nextOpen := fixture.command("open", "owned")
	execute = readBrowserFrame(t, latest, "execute")
	if execute["tab_id"] != float64(6) {
		t.Fatalf("bound open = %v", execute)
	}
	sendBrowserFrame(t, latest, map[string]any{"type": "result", "id": execute["id"], "ok": false, "code": "tab_owned_by_other", "error": "busy"})
	if result := browserChannelResponse(t, <-nextOpen, 200); result["code"] != "tab_owned_by_other" || result["error"] != "busy" {
		t.Fatalf("plugin error = %v", result)
	}

	read := fixture.command("read", "owned")
	execute = readBrowserFrame(t, latest, "execute")
	for _, wrong := range []*websocket.Conn{first, foreign} {
		sendBrowserFrame(t, wrong, map[string]any{"type": "result", "id": execute["id"], "ok": true, "data": "wrong"})
		browserBarrier(t, wrong)
	}
	sendBrowserFrame(t, latest, map[string]any{"type": "result", "id": execute["id"], "ok": true, "data": map[string]any{"text": "right"}})
	if result := browserChannelResponse(t, <-read, 200); result["data"].(map[string]any)["text"] != "right" {
		t.Fatalf("unexpected result: %v", result)
	}
	status := browserChannelResponse(t, fixture.request(browserTestPAT, "GET", browserStatusPath+"?session_id=owned", ""), 200)
	tab := status["bound_tab"].(map[string]any)
	if tab["client_id"] != "latest" || tab["tab_id"] != float64(6) || tab["title"] != "Opening" {
		t.Fatalf("wrong binding: %v", tab)
	}

	read = fixture.command("read", "owned")
	readBrowserFrame(t, latest, "execute")
	sendBrowserFrame(t, first, map[string]any{"type": "bind", "session_id": "owned", "tab_id": 5})
	readBrowserFrame(t, latest, "unbound")
	readBrowserFrame(t, first, "bound")
	browserError(t, <-read, 409, "binding_changed")
}

func TestBrowserChannelReplacementAndDisconnect(t *testing.T) {
	fixture := newBrowserChannelFixture(t, time.Second, 2*time.Second)
	old := fixture.connect(t, browserTestPAT, fixture.owner, "extension", "old")
	sendBrowserFrame(t, old, map[string]any{"type": "bind", "session_id": "owned", "tab_id": 42})
	readBrowserFrame(t, old, "bound")
	pending := fixture.command("read", "owned")
	readBrowserFrame(t, old, "execute")

	current := fixture.connect(t, browserTestPAT, fixture.owner, "extension", "new")
	browserError(t, <-pending, 503, "extension_offline")
	sendBrowserFrame(t, current, map[string]any{"type": "register", "bindings": []any{map[string]any{"session_id": "owned", "tab_id": 42}}})
	readBrowserFrame(t, current, "bound")

	pending = fixture.command("read", "owned")
	execute := readBrowserFrame(t, current, "execute")
	sendBrowserFrame(t, old, map[string]any{"type": "unbind", "tab_id": 42})
	sendBrowserFrame(t, old, map[string]any{"type": "result", "id": execute["id"], "data": "old"})
	browserBarrier(t, old)
	_ = old.Close()
	sendBrowserFrame(t, current, map[string]any{"type": "result", "id": execute["id"], "ok": true})
	result := browserChannelResponse(t, <-pending, 200)
	if result["ok"] != true || len(result["data"].(map[string]any)) != 0 || result["code"] != "" {
		t.Fatalf("unexpected result: %v", result)
	}

	pending = fixture.command("read", "owned")
	readBrowserFrame(t, current, "execute")
	_ = current.Close()
	browserError(t, <-pending, 503, "extension_offline")
	status := browserChannelResponse(t, fixture.request(browserTestPAT, "GET", browserStatusPath+"?session_id=owned", ""), 200)
	if status["online"] != false || status["bound_tab"] != nil || len(status["clients"].([]any)) != 0 {
		t.Fatalf("stale connection state: %v", status)
	}

	reconnected := fixture.connect(t, browserTestPAT, fixture.owner, "extension", "new")
	sendBrowserFrame(t, reconnected, map[string]any{"type": "register", "bindings": []any{map[string]any{"session_id": "owned", "tab_id": 42}}})
	readBrowserFrame(t, reconnected, "bound")
	for _, test := range []struct{ frame, code string }{{"unbind", "stopped_by_user"}, {"tab_closed", "tab_closed"}} {
		sendBrowserFrame(t, reconnected, map[string]any{"type": "bind", "session_id": "owned", "tab_id": 42})
		readBrowserFrame(t, reconnected, "bound")
		pending = fixture.command("read", "owned")
		readBrowserFrame(t, reconnected, "execute")
		sendBrowserFrame(t, reconnected, map[string]any{"type": test.frame, "tab_id": 42})
		browserError(t, <-pending, 409, test.code)
	}
}

func TestBrowserChannelTimeoutAndUnavailableSession(t *testing.T) {
	fixture := newBrowserChannelFixture(t, time.Second, 120*time.Millisecond)
	ws := fixture.connect(t, browserTestPAT, fixture.owner, "extension", "new")
	pending := fixture.command("open", "owned")
	execute := readBrowserFrame(t, ws, "execute")
	browserError(t, <-pending, 504, "command_timeout")
	sendBrowserFrame(t, ws, map[string]any{"type": "result", "id": execute["id"], "ok": true, "data": map[string]int{"tab_id": 7}})
	browserBarrier(t, ws)
	status := browserChannelResponse(t, fixture.request(browserTestPAT, "GET", browserStatusPath+"?session_id=owned", ""), 200)
	if status["bound_tab"] != nil {
		t.Fatalf("late result bound a tab: %v", status)
	}

	// Keep the identity DB available while failing the ownership query.
	if _, err := fixture.channel.db.Exec("DROP TABLE sessions"); err != nil {
		t.Fatal(err)
	}
	browserError(t, <-fixture.command("open", "owned"), 503, "session_unavailable")
	browserError(t, fixture.request(browserTestPAT, "GET", browserStatusPath+"?session_id=owned", ""), 503, "session_unavailable")
}
