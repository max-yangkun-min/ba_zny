package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/users"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
)

const testDaemonKey = "dk_test"

type daemonChannelFixture struct {
	*daemonChannel
	handler    http.Handler
	server     *httptest.Server
	user       string
	serviceKey []byte
	captures   chan json.RawMessage
}

func newDaemonChannelFixture(t *testing.T, store *users.Store) daemonChannelFixture {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	chain := newLocalAuthChain(browserTestVerifier{}, store, nil, "blade_session")
	user, _, err := chain.browserIdentity(ctx, browserTestPAT)
	if err != nil {
		t.Fatal(err)
	}
	for _, statement := range []string{
		`CREATE TABLE user_preferences (user_id TEXT,key TEXT,value TEXT,PRIMARY KEY(user_id,key))`,
		`CREATE TABLE daemon_instances (
		id TEXT PRIMARY KEY,user_id TEXT,machine_id TEXT,label TEXT,hostname TEXT,os TEXT,arch TEXT,
		blade_home TEXT,workspace TEXT,daemon_version TEXT,created_at TEXT,last_seen_at TEXT,
		allowed_paths TEXT DEFAULT '["~/"]',agent_runtimes TEXT DEFAULT '[]',UNIQUE(user_id,machine_id))`,
	} {
		if _, err := store.DB.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := store.DB.Exec("INSERT INTO user_preferences VALUES ($1,'daemon.key',$2)", user, testDaemonKey); err != nil {
		t.Fatal(err)
	}
	if _, err := store.DB.Exec("INSERT INTO user_api_keys(id,user_id,key_hash,revoked_at,last_used_at) VALUES ('daemon-pat',$1,$2,NULL,NULL)", user, fmt.Sprintf("%x", sha256.Sum256([]byte(browserTestPAT)))); err != nil {
		t.Fatal(err)
	}

	key := make([]byte, 32)
	captures := make(chan json.RawMessage, 1)
	retained := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/internal/daemon-capture" || r.Header.Get("Authorization") != serviceauth.Bearer(key) {
			http.Error(w, "unexpected capture route or credential", http.StatusUnauthorized)
			return
		}
		var delivery struct {
			DaemonID string          `json:"daemon_id"`
			UserID   string          `json:"user_id"`
			Event    json.RawMessage `json:"event"`
		}
		if json.NewDecoder(r.Body).Decode(&delivery) != nil || delivery.DaemonID == "" || delivery.UserID != user {
			http.Error(w, "unexpected capture identity", http.StatusBadRequest)
			return
		}
		captures <- delivery.Event
		writeJSON(w, 200, map[string]any{})
	}))
	t.Cleanup(retained.Close)
	queries, err := serverapi.NewPool([]string{retained.URL}, key)
	if err != nil {
		t.Fatal(err)
	}
	channel := &daemonChannel{ctx: ctx, db: store.DB, keyIdentity: chain.browserIdentity, checkKey: chain.checkLocalRevocation,
		userIdentity: chain.ResolveUserID, capture: queries.DeliverDaemonCapture, connections: make(map[string]*daemonConnection)}
	public := routerWithRoutes([]route{
		{path: daemonWSPath, methods: []string{http.MethodGet}, handler: http.HandlerFunc(channel.websocket)},
		{path: daemonTerminalPath, methods: []string{http.MethodGet}, handler: http.HandlerFunc(channel.terminal)},
		{path: phoneDevicesPath, methods: []string{http.MethodGet}, handler: auth.RequireAuthenticated(auth.NewClient(chain), http.HandlerFunc(channel.phoneDevices))},
	}, nil)
	internal := http.NewServeMux()
	internal.Handle("/internal/daemon/", runnerServiceAuth(key, channel.internal()))
	handler := gatewayListenerHandler(loopbackMCPHandler(internal), public, true)
	srv := httptest.NewServer(handler)
	t.Cleanup(srv.Close)
	return daemonChannelFixture{channel, handler, srv, user, key, captures}
}

func (f daemonChannelFixture) dial(t *testing.T, path string, headers ...http.Header) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	var header http.Header
	if len(headers) != 0 {
		header = headers[0]
	}
	ws, response, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(f.server.URL, "http")+path, header)
	if ws != nil {
		t.Cleanup(func() { _ = ws.Close() })
		_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	}
	return ws, response, err
}

func (f daemonChannelFixture) connect(t *testing.T, key, machine, hostname string) (*websocket.Conn, string) {
	t.Helper()
	params := url.Values{"machine_id": {machine}, "hostname": {hostname}, "os": {"android"}}
	var header http.Header
	if strings.HasPrefix(key, "dk_") {
		params.Set("key", key)
	} else {
		header = http.Header{"Authorization": {"Bearer " + key}}
	}
	ws, _, err := f.dial(t, daemonWSPath+"?"+params.Encode(), header)
	if err != nil {
		t.Fatal(err)
	}
	frame := readBrowserFrame(t, ws, "connected")
	id, _ := frame["daemon_id"].(string)
	if id == "" || frame["user_id"] != f.user {
		t.Fatalf("unexpected registration: %v", frame)
	}
	return ws, id
}

func (f daemonChannelFixture) internalRequest(method, path, body string, authenticated bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, "/internal/daemon/"+path, strings.NewReader(body))
	req.RemoteAddr = "127.0.0.1:1234"
	if authenticated {
		req.Header.Set("Authorization", serviceauth.Bearer(f.serviceKey))
	}
	res := httptest.NewRecorder()
	f.handler.ServeHTTP(res, req)
	return res
}

func (f daemonChannelFixture) startRPC(id, method string, timeout float64) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- f.internalRequest("POST", "rpc", fmt.Sprintf(`{"daemon_id":%q,"method":%q,"timeout":%g}`, id, method, timeout), true)
	}()
	return done
}

func readDaemonRPC(t *testing.T, ws *websocket.Conn, method string) string {
	t.Helper()
	var request struct{ ID, Method string }
	if err := ws.ReadJSON(&request); err != nil {
		t.Fatal(err)
	}
	if request.ID == "" || request.Method != method {
		t.Fatalf("unexpected request: %+v", request)
	}
	return request.ID
}

func assertDaemonStatus(t *testing.T, response *httptest.ResponseRecorder, want int) {
	t.Helper()
	if response.Code != want {
		t.Fatalf("got %d, want %d: %s", response.Code, want, response.Body)
	}
}

func TestDaemonChannelRegistrationAndRevocation(t *testing.T) {
	testDaemonRegistration(t, authChainStore(t))
}

func testDaemonRegistration(t *testing.T, store *users.Store) {
	t.Setenv("BLADE_AGENT_HTTP_ADMISSION_LIMITS", "ordinary=1")
	f := newDaemonChannelFixture(t, store)
	for _, path := range []string{"", "?key=dk_wrong&machine_id=m", "?key=dk_test", "?key=bad-token&machine_id=m"} {
		_, res, err := f.dial(t, daemonWSPath+path)
		if err == nil || res.StatusCode != 403 {
			t.Fatalf("%s: response=%v error=%v", path, res, err)
		}
		res.Body.Close()
	}
	old, id := f.connect(t, testDaemonKey, "machine", "office/mac")
	assertPhoneOnline := func(want bool) {
		t.Helper()
		req := httptest.NewRequest(http.MethodGet, phoneDevicesPath, nil)
		req.Header.Set("Authorization", "Bearer "+browserTestPAT)
		res := httptest.NewRecorder()
		f.handler.ServeHTTP(res, req)
		assertDaemonStatus(t, res, http.StatusOK)
		var list struct {
			Phones []phoneDevice
		}
		if err := json.Unmarshal(res.Body.Bytes(), &list); err != nil {
			t.Fatal(err)
		}
		for _, phone := range list.Phones {
			if phone.ID == id && phone.Online == want {
				return
			}
		}
		t.Fatalf("phone %s online=%v missing from %s", id, want, res.Body)
	}
	assertPhoneOnline(true)
	var label string
	if err := f.db.QueryRow("SELECT label FROM daemon_instances WHERE id=$1", id).Scan(&label); err != nil || label != "office-mac" {
		t.Fatalf("registration label: %q, %v", label, err)
	}
	if _, err := f.db.Exec("UPDATE daemon_instances SET label='custom',allowed_paths='[\"/data\"]',last_seen_at='old' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	assertDaemonStatus(t, f.internalRequest("GET", "online?daemon_id="+id, "", false), 401)
	assertDaemonStatus(t, f.internalRequest("POST", "allowed-paths", fmt.Sprintf(`{"daemon_id":%q}`, id), true), 200)
	if frame := readBrowserFrame(t, old, "config_update"); fmt.Sprint(frame["allowed_paths"]) != "[/data]" {
		t.Fatal(frame)
	}

	pending := f.startRPC(id, "report", 5)
	readDaemonRPC(t, old, "report")
	current, reused := f.connect(t, testDaemonKey, "machine", "renamed")
	if id != reused {
		t.Fatalf("reconnect changed daemon ID: %q", reused)
	}
	assertDaemonStatus(t, <-pending, 409)
	if _, _, err := old.ReadMessage(); !websocket.IsCloseError(err, 4002) {
		t.Fatalf("old connection remained open: %v", err)
	}
	sendBrowserFrame(t, current, map[string]any{"type": "pong"})
	sendBrowserFrame(t, current, map[string]any{"type": "runtime_inventory", "runtimes": []map[string]string{{"id": "r1", "provider": "test"}}})
	call := f.startRPC(id, "report", 5)
	requestID := readDaemonRPC(t, current, "report")
	sendBrowserFrame(t, current, map[string]any{"type": "response", "id": requestID, "ok": true, "result": "ok"})
	assertDaemonStatus(t, <-call, 200)
	var runtimes, seen string
	if err := f.db.QueryRow("SELECT label,agent_runtimes,last_seen_at FROM daemon_instances WHERE id=$1", id).Scan(&label, &runtimes, &seen); err != nil ||
		label != "custom" || !strings.Contains(runtimes, `"id":"r1"`) || seen == "old" {
		t.Fatalf("instance: %s %s %s (%v)", label, runtimes, seen, err)
	}
	if res := f.internalRequest("GET", "online-batch?daemon_ids="+id+",missing", "", true); !strings.Contains(res.Body.String(), fmt.Sprintf(`%q:true`, id)) {
		t.Fatal(res.Body)
	}

	call = f.startRPC(id, "runtime_inventory_refresh", 5)
	requestID = readDaemonRPC(t, current, "runtime_inventory_refresh")
	sendBrowserFrame(t, current, map[string]any{"type": "response", "id": requestID, "ok": true,
		"result": map[string]any{"runtimes": []map[string]string{{"id": "r2", "provider": "test"}}}})
	assertDaemonStatus(t, <-call, 200)
	if err := f.db.QueryRow("SELECT agent_runtimes FROM daemon_instances WHERE id=$1", id).Scan(&runtimes); err != nil ||
		!strings.Contains(runtimes, `"status":"unavailable"`) || !strings.Contains(runtimes, `"id":"r2"`) {
		t.Fatalf("refreshed inventory: %s (%v)", runtimes, err)
	}

	pat, patID := f.connect(t, browserTestPAT, "other", "other")
	var used string
	if err := f.db.QueryRow("SELECT last_used_at FROM user_api_keys WHERE id='daemon-pat'").Scan(&used); err != nil || used == "" {
		t.Fatalf("last_used_at: %q (%v)", used, err)
	}
	if _, err := f.db.Exec("UPDATE user_preferences SET value=''"); err != nil {
		t.Fatal(err)
	}
	assertDaemonStatus(t, f.internalRequest("POST", "disconnect", fmt.Sprintf(`{"user_id":%q,"reason":"daemon key revoked"}`, f.user), true), 200)
	if _, _, err := current.ReadMessage(); !websocket.IsCloseError(err, 4002) {
		t.Fatalf("revoked connection remained open: %v", err)
	}
	if f.connection(id) != nil || f.connection(patID) == nil {
		t.Fatal("incorrect connections after revocation")
	}
	assertPhoneOnline(false)
	if _, err := f.db.Exec("UPDATE user_api_keys SET revoked_at='now' WHERE id='daemon-pat'"); err != nil {
		t.Fatal(err)
	}
	if !f.keyRevoked(f.connection(patID)) {
		t.Fatal("live PAT revocation was not detected")
	}
	_, res, err := f.dial(t, daemonWSPath+"?machine_id=third", http.Header{"Authorization": {"Bearer " + browserTestPAT}})
	if err == nil || res.StatusCode != 403 {
		t.Fatalf("revoked PAT handshake: %v %v", res, err)
	}
	res.Body.Close()
	_ = pat.Close()
}

func TestDaemonChannelRPCAndTerminal(t *testing.T) {
	f := newDaemonChannelFixture(t, authChainStore(t))
	ws, id := f.connect(t, testDaemonKey, "machine", "host")
	call := f.startRPC(id, "unknown", 5)
	requestID := readDaemonRPC(t, ws, "unknown")
	sendBrowserFrame(t, ws, map[string]any{"type": "response", "id": requestID, "ok": false, "code": "unknown_method"})
	assertDaemonStatus(t, <-call, 410)
	call = f.startRPC(id, "slow", 0.02)
	readDaemonRPC(t, ws, "slow")
	assertDaemonStatus(t, <-call, 504)
	f.mu.Lock()
	count := len(f.connections[id].pending)
	f.mu.Unlock()
	if count != 0 {
		t.Fatalf("%d pending requests after timeout", count)
	}

	terminalPath := strings.ReplaceAll(strings.ReplaceAll(daemonTerminalPath, "{instance_id}", id), "{session_id}", "term")
	if _, res, err := f.dial(t, terminalPath+"?token="+browserOtherPAT); err == nil || res.StatusCode != 403 {
		t.Fatalf("foreign terminal: %v %v", res, err)
	} else {
		res.Body.Close()
	}
	terminal, _, err := f.dial(t, terminalPath+"?token="+browserTestPAT)
	if err != nil {
		t.Fatal(err)
	}
	requestID = readDaemonRPC(t, ws, "terminal_session_poll")
	sendBrowserFrame(t, ws, map[string]any{"type": "response", "id": requestID, "ok": true, "result": map[string]string{"output": "initial"}})
	if snap := readBrowserFrame(t, terminal, "terminal_snapshot"); snap["output"] != "initial" {
		t.Fatal(snap)
	}
	sendBrowserFrame(t, terminal, map[string]any{"type": "input", "data": "hello"})
	if frame := readBrowserFrame(t, ws, "terminal_input"); frame["params"].(map[string]any)["data"] != "hello" {
		t.Fatal(frame)
	}
	for _, kind := range []string{"terminal_output", "terminal_error"} {
		sendBrowserFrame(t, ws, map[string]string{"type": kind, "session_id": "different"})
		sendBrowserFrame(t, ws, map[string]string{"type": kind, "session_id": "term"})
		if frame := readBrowserFrame(t, terminal, kind); frame["session_id"] != "term" {
			t.Fatal(frame)
		}
	}
	sendBrowserFrame(t, ws, map[string]any{"type": "terminal_exit", "session_id": "different", "code": 1})
	sendBrowserFrame(t, ws, map[string]any{"type": "terminal_exit", "session_id": "term", "code": 0})
	if frame := readBrowserFrame(t, terminal, "terminal_exit"); frame["session_id"] != "term" || frame["code"] != float64(0) {
		t.Fatal(frame)
	}
	sendBrowserFrame(t, ws, map[string]string{"type": "daemon:capture_frame", "session_id": "owned", "data_base64": "frame"})
	select {
	case capture := <-f.captures:
		if !strings.Contains(string(capture), `"session_id":"owned"`) {
			t.Fatal(string(capture))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("capture was not delivered")
	}
}
