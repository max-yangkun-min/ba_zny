package server

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/tools"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"google.golang.org/grpc"
)

// This integrates the actual lazy dispatcher, authenticated platform transport,
// account store and change notification. The BSS binding is a fixture; this is
// intentionally not evidence of real runner/sandbox acceptance.
func TestPackToolPlatformRoundTrip(t *testing.T) {
	db := sessionHandlerDB(t)
	for _, q := range []string{`CREATE TABLE IF NOT EXISTS user_preferences(user_id TEXT,"key" TEXT,value TEXT,updated_at TEXT,PRIMARY KEY(user_id,"key"))`, `CREATE TABLE pack_version(name TEXT,version TEXT,manifest TEXT,files TEXT,digest TEXT,author_user_id TEXT,created_at TEXT,PRIMARY KEY(name,version))`, `CREATE TABLE pack_install(user_id TEXT,name TEXT,version TEXT,enabled BOOLEAN,source TEXT,updated_at TEXT,PRIMARY KEY(user_id,name))`} {
		if _, e := db.Exec(q); e != nil {
			t.Fatal(e)
		}
	}
	store, e := pack.New(db, false, "../../..")
	if e != nil {
		t.Fatal(e)
	}
	if _, e = store.SelectStyle(context.Background(), "u1", "clean"); e != nil {
		t.Fatal(e)
	}
	notifications := 0
	h := &packHandler{store: store, auth: sessionHandlerAuth(t, "u1"), notify: func(_ context.Context, event, room string, p any) error {
		notifications++
		if event != "profile:changed" || room != "user:u1" {
			t.Fatal(event, room)
		}
		return nil
	}}
	table := []route{{path: profilePath, methods: []string{"GET"}, handler: h}, {path: packsPath + "/layout", methods: []string{"POST"}, handler: h}, {path: stylesPath + "/reset", methods: []string{"POST"}, handler: h}}
	identity := func(_ context.Context, r *http.Request) (string, *bladeauth.Claims, error) {
		if r.Header.Get("Authorization") != "Bearer run-token" {
			return "", nil, fmt.Errorf("bad token")
		}
		return "u1", nil, nil
	}
	owner := func(_ *http.Request, sid, uid string) bool {
		var actual string
		return db.QueryRow("SELECT user_id FROM sessions WHERE id=?", sid).Scan(&actual) == nil && actual == uid
	}
	platform := platformAPIHandler(routerWithSessionAdmission(table, nil, false), identity, owner)
	gateway := httptest.NewServer(runnerServiceAuth(make([]byte, 32), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasSuffix(r.URL.Path, "/plugins/search-catalog") {
			writeSearchJSON(w, 200, []any{})
			return
		}
		platform.ServeHTTP(w, r)
	})))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	listener, e := net.Listen("tcp", "127.0.0.1:0")
	if e != nil {
		t.Fatal(e)
	}
	grpcServer := grpc.NewServer()
	bsspb.RegisterLifecycleServiceServer(grpcServer, platformTestLifecycleServer{})
	go func() { _ = grpcServer.Serve(listener) }()
	t.Cleanup(func() { grpcServer.Stop(); _ = listener.Close() })
	t.Setenv("BLADE_SERVICE_SANDBOX_URL", listener.Addr().String())
	t.Setenv("BLADE_SANDBOX_SERVICE_TOKEN", "fixture")
	spec := serverapi.RunSpec{SessionID: "owned", UserID: "u1", Mode: "executing", CWD: "/root/work", WorkspaceRoot: "/root/work", SandboxServiceSpec: &serverapi.SandboxServiceSpec{UserID: "u1"}}
	dispatcher, e := tools.New(context.Background(), spec, serverapi.Credential{}, map[string]string{"BLADE_API_TOKEN": "run-token"}, api, make([]byte, 32), t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	defer dispatcher.Close()
	search := dispatcher.Call(context.Background(), "root", "lazy:search", "search", map[string]any{"query": "pack_profile_read"})
	if search.IsError || !strings.Contains(search.Output, "platform:pack/pack_profile_read") {
		t.Fatal(search)
	}
	read := dispatcher.Call(context.Background(), "root", "lazy:run", "read", map[string]any{"tool": "platform:pack/pack_profile_read", "arguments": map[string]any{}})
	if read.IsError || !strings.Contains(read.Output, "fixed.reset") || strings.Contains(read.Output, `"agent"`) {
		t.Fatal(read)
	}
	apply := func(ops []any) bool {
		result := dispatcher.Call(context.Background(), "root", "lazy:run", "apply", map[string]any{"tool": "platform:pack/pack_layout_apply", "arguments": map[string]any{"ops": ops}})
		return result.IsError
	}
	if apply([]any{map[string]any{"op": "hide", "target": "right.browser"}}) {
		t.Fatal("valid layout failed")
	}
	before, e := store.Profile(context.Background(), "u1")
	if e != nil || !slices.Contains(before.Hidden, "right.browser") {
		t.Fatal(e, before)
	}
	if !apply([]any{map[string]any{"op": "hide", "target": "right.phone"}, map[string]any{"op": "hide", "target": "fixed.reset"}}) {
		t.Fatal("reserved operation accepted")
	}
	after, _ := store.Profile(context.Background(), "u1")
	if before.Version != after.Version || notifications != 1 {
		t.Fatal("invalid patch wrote or notified")
	}
	for _, op := range []string{"add", "move"} {
		if !apply([]any{map[string]any{"op": op, "target": "right.browser"}}) {
			t.Fatal("unsupported personal operation accepted", op)
		}
	}
	reset := dispatcher.Call(context.Background(), "agent:one", "lazy:run", "reset", map[string]any{"tool": "platform:pack/pack_reset", "arguments": map[string]any{}})
	if reset.IsError {
		t.Fatal(reset)
	}
	var p pack.Profile
	if json.Unmarshal([]byte(reset.Output), &p) != nil || slices.Contains(p.Hidden, "right.browser") || p.Style.Name != "full" || notifications != 2 {
		t.Fatal(reset, notifications)
	}
}
