package server

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/gorilla/websocket"
)

const transferTestSession = "/api/sessions/s1/computers/Desktop/transfers"

type transferFixture struct {
	daemonChannelFixture
	store    *computerTransferStore
	router   http.Handler
	ws       *websocket.Conn
	daemonID string
}

func newTransferFixture(t *testing.T) transferFixture {
	t.Helper()
	users := authChainStore(t)
	f := newDaemonChannelFixture(t, users)
	ws, daemonID := f.connect(t, testDaemonKey, "desktop", "Desktop")
	for _, q := range []string{
		"CREATE TABLE sessions (id TEXT PRIMARY KEY, user_id TEXT)",
		"CREATE TABLE session_computers (session_id TEXT, daemon_id TEXT, enabled BOOLEAN)",
		"INSERT INTO sessions VALUES ('s1',$1),('s2',$1),('other','other-user')",
		"UPDATE daemon_instances SET blade_home='/home/remote/.blade' WHERE user_id=$1",
	} {
		var err error
		if strings.Contains(q, "$1") {
			_, err = users.DB.Exec(q, f.user)
		} else {
			_, err = users.DB.Exec(q)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	store := &computerTransferStore{root: t.TempDir(), entries: make(map[string]*computerTransfer)}
	handlers := &computerTransfers{store: store, daemons: f.daemonChannel}
	client := auth.NewClient(newLocalAuthChain(browserTestVerifier{}, users, nil, "blade_session"))
	var active []route
	for _, candidate := range routes {
		switch {
		case strings.HasPrefix(candidate.path, sessionTransfersPath):
			candidate.handler = auth.RequireAuthenticated(client, http.HandlerFunc(handlers.session))
		case strings.HasPrefix(candidate.path, daemonTransfersPath):
			candidate.handler = http.HandlerFunc(handlers.ticket)
		default:
			continue
		}
		active = append(active, candidate)
	}
	return transferFixture{f, store, routerWithRoutes(active, nil), ws, daemonID}
}

func (f transferFixture) request(ctx context.Context, method, target, body string, authorized bool) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body)).WithContext(ctx)
	if authorized {
		req.Header.Set("Authorization", "Bearer "+browserTestPAT)
	}
	res := httptest.NewRecorder()
	f.router.ServeHTTP(res, req)
	return res
}

func (f transferFixture) start(ctx context.Context, method, target, body string) <-chan *httptest.ResponseRecorder {
	result := make(chan *httptest.ResponseRecorder, 1)
	go func() { result <- f.request(ctx, method, target, body, true) }()
	return result
}

func readTransferRPC(t *testing.T, ws *websocket.Conn, method string) (string, map[string]any) {
	t.Helper()
	var wire struct {
		ID, Method string
		Params     map[string]any
	}
	if err := ws.ReadJSON(&wire); err != nil {
		t.Fatal(err)
	}
	if wire.ID == "" || wire.Method != method {
		t.Fatalf("expected RPC %s, got %s", method, wire.Method)
	}
	return wire.ID, wire.Params
}

func replyTransferRPC(t *testing.T, ws *websocket.Conn, id string, result any) {
	t.Helper()
	if err := ws.WriteJSON(map[string]any{"type": "response", "id": id, "ok": true, "result": result}); err != nil {
		t.Fatal(err)
	}
}

func transferStateFrom(t *testing.T, res *httptest.ResponseRecorder, want string, received int64) transferResponse {
	t.Helper()
	assertDaemonStatus(t, res, 200)
	var state transferResponse
	if err := json.Unmarshal(res.Body.Bytes(), &state); err != nil || state.State != want || state.Received != received || state.ChunkSize != transferChunk {
		t.Fatalf("want %s at %d, got %s (%v)", want, received, res.Body, err)
	}
	return state
}

func TestComputerTransferPush(t *testing.T) {
	f := newTransferFixture(t)
	ctx := context.Background()
	req := func(method, target, body string) *httptest.ResponseRecorder {
		return f.request(ctx, method, target, body, true)
	}
	state := transferStateFrom(t, req("POST", transferTestSession, fmt.Sprintf(
		`{"direction":"push","remote_path":"~/work/file","size":6,"sha256":"%x"}`, sha256.Sum256([]byte("abcdef")))), "uploading", 0)
	base := transferTestSession + "/" + state.ID
	assertDaemonStatus(t, req("PUT", base+"/chunk?offset=1", "ab"), 409)
	transferStateFrom(t, req("PUT", base+"/chunk?offset=0", "ab"), "uploading", 2)
	assertDaemonStatus(t, req("POST", base+"/commit", ""), 409)
	assertDaemonStatus(t, req("PUT", base+"/chunk?offset=2", "12345"), 413)
	assertDaemonStatus(t, req("PUT", base+"/chunk?offset=0", "ab"), 409)
	transferStateFrom(t, req("GET", base, ""), "uploading", 2)
	transferStateFrom(t, req("PUT", base+"/chunk?offset=2", "cdef"), "uploading", 6)
	assertDaemonStatus(t, req("GET", strings.Replace(base, "/s1/", "/s2/", 1), ""), 404)
	assertDaemonStatus(t, req("GET", strings.Replace(base, "/s1/", "/other/", 1), ""), 403)
	assertDaemonStatus(t, f.request(ctx, "GET", base, "", false), 401)
	assertDaemonStatus(t, req("GET", base+"/content", ""), 400)
	_, _ = f.connect(t, testDaemonKey, "other-desktop", "Other")
	assertDaemonStatus(t, req("POST", strings.Replace(base, "/Desktop/", "/Other/", 1)+"/commit", ""), 404)

	commit := f.start(ctx, "POST", base+"/commit", "")
	rpc, params := readTransferRPC(t, f.ws, "transfer_pull")
	endpoint, ticket := daemonTransfersPath+state.ID, "?token="+params["token"].(string)
	if params["endpoint"] != endpoint || params["path"] != "/home/remote/work/file" || params["size"] != float64(6) {
		t.Fatal("invalid transfer_pull parameters")
	}
	transferStateFrom(t, req("POST", base+"/commit", ""), "delivering", 6)
	assertDaemonStatus(t, req("GET", endpoint+"/state?token=wrong", ""), 404)
	assertDaemonStatus(t, req("PUT", endpoint+"/chunk"+ticket+"&offset=0", "ab"), 400)
	assertDaemonStatus(t, req("GET", endpoint+"/content"+ticket+"&offset=-1", ""), 416)
	res := f.request(ctx, "GET", endpoint+"/content"+ticket+"&offset=2&length=2", "", false)
	assertDaemonStatus(t, res, 200)
	if res.Body.String() != "cd" || res.Header().Get("Content-Type") != "application/octet-stream" {
		t.Fatalf("incorrect content: %q", res.Body)
	}
	transferStateFrom(t, f.request(ctx, "POST", endpoint+"/complete"+ticket, "", false), "done", 6)
	replyTransferRPC(t, f.ws, rpc, nil)
	transferStateFrom(t, <-commit, "done", 6)
	transferStateFrom(t, req("POST", endpoint+"/failed"+ticket, ""), "done", 6)
	transferStateFrom(t, req("POST", endpoint+"/complete"+ticket, ""), "done", 6)
	transferStateFrom(t, req("POST", base+"/commit", ""), "done", 6)
	onDisk := f.store.get(state.ID).path
	assertDaemonStatus(t, req("DELETE", base, ""), 204)
	if _, err := os.Stat(onDisk); !os.IsNotExist(err) {
		t.Fatalf("spool was not deleted: %v", err)
	}
	assertDaemonStatus(t, req("GET", endpoint+"/state"+ticket, ""), 404)
}

func TestComputerTransferPull(t *testing.T) {
	for _, test := range []struct{ name, body, checksum, state string }{
		{"resumed", "abcd", fmt.Sprintf("%x", sha256.Sum256([]byte("abcd"))), "ready"},
		{"empty", "", "", "ready"},
		{"checksum", "bad", "mismatch", "failed"},
	} {
		t.Run(test.name, func(t *testing.T) {
			f := newTransferFixture(t)
			ctx := context.Background()
			create := f.start(ctx, "POST", transferTestSession,
				fmt.Sprintf(`{"direction":"pull","remote_path":"sample","sha256":%q}`, test.checksum))
			rpc, params := readTransferRPC(t, f.ws, "path_info")
			if params["path"] != "/home/remote/sample" {
				t.Fatalf("wrong anchored path: %v", params["path"])
			}
			replyTransferRPC(t, f.ws, rpc, map[string]any{"exists": true, "size": len(test.body)})
			rpc, params = readTransferRPC(t, f.ws, "transfer_push")
			replyTransferRPC(t, f.ws, rpc, nil)
			state := transferStateFrom(t, <-create, "uploading", 0)
			base, endpoint := transferTestSession+"/"+state.ID, daemonTransfersPath+state.ID
			if params["endpoint"] != endpoint {
				t.Fatal("transfer_push endpoint must be relative to the connected server")
			}
			ticket := "?token=" + params["token"].(string)
			req := func(method, target, body string, session bool) *httptest.ResponseRecorder {
				return f.request(ctx, method, target, body, session)
			}
			assertDaemonStatus(t, req("GET", base+"/content", "", true), 409)
			assertDaemonStatus(t, req("GET", endpoint+"/content"+ticket, "", false), 400)
			assertDaemonStatus(t, req("POST", endpoint+"/complete"+ticket, "", false), 400)
			assertDaemonStatus(t, req("GET", daemonTransfersPath+"other/state"+ticket, "", false), 404)
			offset := 0
			if test.name == "resumed" {
				transferStateFrom(t, req("PUT", endpoint+"/chunk"+ticket+"&offset=0", test.body[:2], false), "uploading", 2)
				transferStateFrom(t, req("GET", endpoint+"/state"+ticket, "", false), "uploading", 2)
				offset = 2
			}
			transferStateFrom(t, req("PUT", endpoint+"/chunk"+ticket+fmt.Sprintf("&offset=%d", offset), test.body[offset:], false), test.state, int64(len(test.body)))
			res := req("GET", base+"/content?offset=0&length=2", "", true)
			if test.state == "failed" {
				assertDaemonStatus(t, res, 409)
			} else {
				assertDaemonStatus(t, res, 200)
				if res.Body.String() != test.body[:min(2, len(test.body))] {
					t.Fatal("content mismatch")
				}
			}
		})
	}
}

func TestComputerTransferLimitsAndFailures(t *testing.T) {
	f := newTransferFixture(t)
	ctx := context.Background()
	req := func(method, target, body string) *httptest.ResponseRecorder {
		return f.request(ctx, method, target, body, true)
	}
	create := func(size int64, checksum string) *httptest.ResponseRecorder {
		return req("POST", transferTestSession, fmt.Sprintf(`{"direction":"push","remote_path":"/tmp/file","size":%d,"sha256":%q}`, size, checksum))
	}
	big := transferStateFrom(t, create(transferMax, ""), "uploading", 0)
	if big.Size != transferMax {
		t.Fatal("2 GiB boundary was not preserved")
	}
	assertDaemonStatus(t, create(transferMax+1, ""), 413)
	assertDaemonStatus(t, create(-1, ""), 400)
	assertDaemonStatus(t, req("PUT", transferTestSession+"/"+big.ID+"/chunk?offset=0", strings.Repeat("x", transferChunk+1)), 413)
	bad := transferStateFrom(t, create(0, "bad"), "uploading", 0)
	assertDaemonStatus(t, req("POST", transferTestSession+"/"+bad.ID+"/commit", ""), 409)
	transferStateFrom(t, req("GET", transferTestSession+"/"+bad.ID, ""), "failed", 0)

	empty := transferStateFrom(t, create(0, fmt.Sprintf("%x", sha256.Sum256(nil))), "uploading", 0)
	commit := f.start(ctx, "POST", transferTestSession+"/"+empty.ID+"/commit", "")
	id, _ := readTransferRPC(t, f.ws, "transfer_pull")
	if err := f.ws.WriteJSON(map[string]any{"type": "response", "id": id, "ok": false, "code": "unknown_method"}); err != nil {
		t.Fatal(err)
	}
	res := <-commit
	assertDaemonStatus(t, res, 410)
	if !strings.Contains(res.Body.String(), "daemon_upgrade_required") {
		t.Fatal("missing legacy CLI upgrade marker")
	}

	wait, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	late := f.start(wait, "POST", transferTestSession, `{"direction":"pull","remote_path":"sample"}`)
	readTransferRPC(t, f.ws, "path_info")
	assertDaemonStatus(t, <-late, 504)
	gone := f.connection(f.daemonID)
	f.remove(gone, "test")
	assertDaemonStatus(t, req("POST", transferTestSession, `{"direction":"pull","remote_path":"sample"}`), 409)

	if _, err := f.db.Exec("INSERT INTO session_computers VALUES ('s1',$1,FALSE)", f.daemonID); err != nil {
		t.Fatal(err)
	}
	assertDaemonStatus(t, create(1, ""), 403)
	if _, err := f.db.Exec("DROP TABLE session_computers"); err != nil {
		t.Fatal(err)
	}
	assertDaemonStatus(t, create(1, ""), 503)
}

func TestComputerTransferSpoolConcurrency(t *testing.T) {
	ctx := context.Background()
	s := &computerTransferStore{root: t.TempDir(), entries: make(map[string]*computerTransfer)}
	orphan := filepath.Join(s.root, "tr_orphan")
	if err := os.WriteFile(orphan, []byte("orphan"), 0600); err != nil {
		t.Fatal(err)
	}
	h := computerTransfers{store: s}
	oldTicket := httptest.NewRecorder()
	request := httptest.NewRequest("GET", "/tr_orphan?token=expired", nil)
	request.SetPathValue("transfer_id", "tr_orphan")
	h.ticket(oldTicket, request)
	assertDaemonStatus(t, oldTicket, 404)
	if _, err := os.Stat(orphan); err != nil {
		t.Fatalf("old ticket triggered spool cleanup: %v", err)
	}
	entry, err := s.create(ctx, "session", "user", "daemon", "push", "file", 1, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(entry.path); err != nil {
		t.Fatalf("first create lost its spool file: %v", err)
	}
	if _, err := os.Stat(orphan); !os.IsNotExist(err) {
		t.Fatalf("first create left an orphan: %v", err)
	}

	entry.mu.Lock()
	entry.touched = time.Now().Add(-2 * transferIdle)
	s.sweep(ctx, time.Now()) // The entry is busy, even though the clock says it is old.
	if entry.deleted {
		t.Fatal("sweep removed an active transfer")
	}
	entry.mu.Unlock()
	status := httptest.NewRecorder()
	h.operate(status, httptest.NewRequest("GET", "/transfers/"+entry.response.ID, nil), entry, false)
	s.sweep(ctx, time.Now())
	if s.get(entry.response.ID) == nil {
		t.Fatal("status poll did not refresh the idle timeout")
	}

	s.sweep(ctx, time.Now().Add(transferIdle+time.Second))
	if s.get(entry.response.ID) != nil {
		t.Fatal("idle transfer survived sweep")
	}
	if _, err := os.Stat(entry.path); !os.IsNotExist(err) {
		t.Fatalf("swept transfer left a spool file: %v", err)
	}
	entry, err = s.create(ctx, "session", "user", "daemon", "push", "file", 1, "")
	if err != nil {
		t.Fatal(err)
	}
	var ops sync.WaitGroup
	for _, request := range []struct {
		method, tail, body string
		ticket             bool
	}{
		{"PUT", "/chunk?offset=0", "a", false},
		{"GET", "/content", "", true},
		{"DELETE", "", "", false},
	} {
		ops.Go(func() {
			w := httptest.NewRecorder()
			r := httptest.NewRequest(request.method, "/transfers/"+entry.response.ID+request.tail, strings.NewReader(request.body))
			h.operate(w, r, entry, request.ticket)
			if w.Code != 200 && w.Code != 204 && w.Code != 404 {
				t.Errorf("%s returned %d", request.method, w.Code)
			}
		})
	}
	ops.Go(func() { s.sweep(ctx, time.Now().Add(transferIdle+time.Second)) })
	ops.Wait()
	if s.get(entry.response.ID) != nil {
		t.Fatal("deleted transfer is still indexed")
	}
	if _, err := os.Stat(entry.path); !os.IsNotExist(err) {
		t.Fatalf("deleted transfer left a spool file: %v", err)
	}
}

func TestComputerTransferPathAnchoring(t *testing.T) {
	for _, test := range []struct{ home, workspace, input, want string }{
		{"/home/remote/.blade", "/other", "~/data/../file", "/home/remote/data/../file"},
		{"/.blade", "/other", ".", "/"},
		{"", "/work", "dir/file", "/work/dir/file"},
		{`C:\Users\Remote\.blade`, "", "~/dir/file", `C:\Users\Remote\dir\file`},
		{`C:\.blade`, "", "~", `C:\`},
		{`\\machine\share\remote\.blade`, "", "dir/file", `\\machine\share\remote\dir\file`},
		{"/home/remote/.blade", "", `D:\dir\file`, `D:\dir\file`},
	} {
		c := transferComputer{bladeHome: test.home, workspace: test.workspace}
		got, err := c.anchor(test.input)
		if err != nil || got != test.want {
			t.Errorf("anchor %q at %q: got %q, %v; want %q", test.input, test.home, got, err, test.want)
		}
	}
	if _, err := (transferComputer{}).anchor("relative"); err == nil || err.status != 409 {
		t.Fatalf("expected relative path without a home to return 409, got %v", err)
	}
}

func TestComputerTransferOpenAPI(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for _, candidate := range routes {
		if !strings.HasPrefix(candidate.path, sessionTransfersPath) && !strings.HasPrefix(candidate.path, daemonTransfersPath) {
			continue
		}
		for _, method := range candidate.methods {
			op, _ := paths[candidate.path][strings.ToLower(method)].(map[string]any)
			if op["x-served-by"] != "go" || !strings.Contains(fmt.Sprint(op["parameters"]), "path") {
				t.Fatalf("%s %s missing typed Go declaration: %v", method, candidate.path, op)
			}
			if method == "PUT" && !strings.Contains(fmt.Sprint(op["requestBody"]), "application/octet-stream") {
				t.Fatal("missing binary upload body")
			}
			if strings.HasPrefix(candidate.path, daemonTransfersPath) && !strings.Contains(fmt.Sprint(op["parameters"]), "token") {
				t.Fatal("missing ticket query parameter")
			}
		}
	}
}
