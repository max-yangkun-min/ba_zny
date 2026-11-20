package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

// Real Python HTTP login/session/me, Go envelope verification, public Socket.IO
// handshake and chat:append, and SQLite prepared-origin persistence. The OAuth
// identity provider and socket worker are fixtures; no live runner/model claim.
func TestNativeLoginMeSocketPreparedOrigin(t *testing.T) {
	if os.Getenv("NATIVE_AUTH_TEST") != "1" {
		t.Skip("opt-in Python/Go integration requires uv dependencies")
	}
	fixture := filepath.Join(t.TempDir(), "credentials.json")
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	command := exec.CommandContext(ctx, "uv", "run", "pytest", "-q", "-n", "0", "tests/test_sdk_authorization.py::test_native_socket_credential_fixture")
	command.Dir = filepath.Clean("../../..")
	command.Env = append(os.Environ(), "NATIVE_CREDENTIAL_FIXTURE="+fixture, "SERVER_LOG_PATH="+filepath.Join(t.TempDir(), "server.log"))
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("Python HTTP fixture: %v\n%s", err, output)
	}
	var credentials []struct {
		Name  string
		Token string
		Owner bool
	}
	data, err := os.ReadFile(fixture)
	if err != nil {
		t.Fatal(err)
	}
	if err = json.Unmarshal(data, &credentials); err != nil || len(credentials) != 4 {
		t.Fatalf("fixture: %v", err)
	}
	for _, credential := range credentials {
		t.Run(credential.Name, func(t *testing.T) {
			chain, users := newTestChain(t, &fakeVerifier{claims: claimsFor("sdk-user")}, nil)
			chain.purposeKey = []byte(strings.Repeat("k", 32))
			identity, err := chain.socketIdentity(ctx, bearer(credential.Token))
			if err != nil {
				t.Fatal(err)
			}
			if identity.TrustedOwner != credential.Owner {
				t.Errorf("HTTP /me credential owner=%v want=%v", identity.TrustedOwner, credential.Owner)
			}
			if _, err = users.DB.Exec(actiongate.OriginSchema); err != nil {
				t.Fatal(err)
			}
			createChatQueueTables(t, users.DB)
			actions := &actiongate.Store{DB: users.DB}
			store := chatqueue.Store{DB: users.DB, OnPrepared: confirmPreparedOrigin(actions)}
			worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path == "/api/internal/socket/connect" {
					json.NewEncoder(w).Encode(map[string]any{"generation": "test", "session": map[string]any{"user_id": identity.UserID}})
					return
				}
				json.NewEncoder(w).Encode(map[string]any{})
			}))
			defer worker.Close()
			cache := miniredis.RunT(t)
			options := redis.Options{Addr: cache.Addr()}
			gateway, err := socketiogateway.New(ctx, &options, []string{worker.URL}, nil, chain.socketIdentity, nil)
			if err != nil {
				t.Fatal(err)
			}
			defer gateway.Close()
			gateway.ConfigureBusiness((queueBusiness{
				store: store, workspace: t.TempDir(),
				backendToken: func(token string) bool { return backendToken(chain.purposeKey, token) },
				access:       func(context.Context, string, string) (string, error) { return "owner", nil },
				control: func(context.Context, string) (runnerControlState, error) {
					return runnerControlState{RunID: "running", Status: "running", Source: "runner"}, nil
				},
				reconcile: func(context.Context, string) error { return nil },
			}).handlers())
			server := httptest.NewServer(gateway.Handler())
			defer server.Close()
			conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			conn.SetReadDeadline(time.Now().Add(5 * time.Second))
			if _, _, err = conn.ReadMessage(); err != nil {
				t.Fatal(err)
			}
			connect, _ := json.Marshal(map[string]string{"token": credential.Token})
			if err = conn.WriteMessage(websocket.TextMessage, append([]byte("40"), connect...)); err != nil {
				t.Fatal(err)
			}
			if _, frame, e := conn.ReadMessage(); e != nil || !strings.HasPrefix(string(frame), "40") {
				t.Fatalf("Socket.IO handshake: %s %v", frame, e)
			}
			call, _ := json.Marshal([]any{"chat:append", map[string]any{"session_id": "s1", "client_request_id": "native-input", "message": "hello", "options": map[string]any{}}})
			if err = conn.WriteMessage(websocket.TextMessage, append([]byte("421"), call...)); err != nil {
				t.Fatal(err)
			}
			var ack []struct{ Status string }
			for {
				_, frame, e := conn.ReadMessage()
				if e != nil {
					t.Fatal(e)
				}
				if strings.HasPrefix(string(frame), "431[") {
					if e = json.Unmarshal(frame[3:], &ack); e != nil {
						t.Fatal(e)
					}
					break
				}
			}
			if len(ack) != 1 || ack[0].Status != "ok" {
				t.Fatalf("append: %+v", ack)
			}
			receipt, err := store.Prepared(ctx, "s1", "native-input")
			if err != nil || receipt.Status != "accepted" {
				t.Fatalf("prepared receipt: %+v %v", receipt, err)
			}
			var bound int
			err = users.DB.QueryRowContext(ctx, `SELECT count(*) FROM input_origin_bindings WHERE owner_id=? AND session_id='s1' AND request_id='native-input' AND item_id<>''`, identity.UserID).Scan(&bound)
			if err != nil {
				t.Fatal(err)
			}
			if (bound == 1) != credential.Owner {
				t.Fatalf("persisted origin bindings: %d want owner=%v", bound, credential.Owner)
			}
		})
	}
}
