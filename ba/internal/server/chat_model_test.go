package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/gorilla/websocket"
	"github.com/redis/go-redis/v9"
)

func TestSelectModelResumesOnlyModelFailureAndRetainsRuntimeSettings(t *testing.T) {
	for _, reason := range []string{"model_error", "context_length_exceeded", "user_stop", "paused", "completed"} {
		t.Run(reason, func(t *testing.T) {
			c, d := chatRuntimeFixture(t)
			ctx := context.Background()
			ciphertext, err := serviceauth.EncryptRuntimeSecrets(d.key, "s1", "old", serviceauth.RuntimeSecrets{RuntimeEnv: map[string]string{"APP_SECRET": "test-private"}, RegistryToken: "test-registry"})
			if err != nil {
				t.Fatal(err)
			}
			yes := true
			original := runner.RunRequest{SessionID: "s1", UserID: "u", RunID: "old", Kind: "start", RuntimeEnv: ciphertext, Input: &runner.ChatInput{Message: json.RawMessage(`"original task"`), Headless: &yes, OutputSchema: json.RawMessage(`{"type":"object"}`), Refs: json.RawMessage(`[{"type":"skill","id":"task-reference"}]`), RoomNote: "keep original context", ModeOverride: "planning"}}
			start, _ := sessions.RunStartEntry("old", json.RawMessage(`{"session_id":"s1"}`))
			start.Extra["recovery_request"], _ = json.Marshal(original)
			status := "failed"
			if reason == "user_stop" {
				status = "interrupted"
			}
			if reason == "paused" {
				status = "waiting_for_input"
			}
			if reason == "completed" {
				status = "completed"
			}
			end, _ := sessions.RunEndEntry("old", sessions.RunOutcome{Status: status, FinishReason: reason})
			writer, err := (runner.HistoryWrites{Workspace: c.business.workspace, Queue: c.queue}).Open(ctx, "s1")
			if err != nil {
				t.Fatal(err)
			}
			for _, entry := range []sessions.Entry{start, end} {
				if _, err = writer.Append(ctx, entry); err != nil {
					t.Fatal(err)
				}
			}
			if err = writer.Close(); err != nil {
				t.Fatal(err)
			}
			selected := ""
			c.selectModelInput = func(_ context.Context, input, output any) error {
				selected = input.(map[string]any)["model"].(string)
				return json.Unmarshal([]byte(`{"model":"new"}`), output)
			}
			wantStatus := "ok"
			if reason == "model_error" {
				c.business.broadcast = func(context.Context, string, string, any) error {
					return errors.New("relay unavailable")
				}
				wantStatus = "error"
			}
			value, err := c.selectModelNow(ctx, socketiogateway.Identity{UserID: "u"}, []any{map[string]any{"session_id": "s1", "model": "new"}})
			if err != nil || value.(map[string]any)["status"] != wantStatus || selected != "new" {
				t.Fatalf("selection: %v %v", value, err)
			}
			if wantStatus == "error" {
				ack := value.(map[string]any)
				if ack["model"] != "new" || !strings.Contains(ack["message"].(string), "模型已切换") {
					t.Fatalf("partial success was not reported: %v", ack)
				}
			}
			runs := pendingQueueRuns(t, c.queue)
			if reason != "model_error" && reason != "context_length_exceeded" {
				if len(runs) != 0 {
					t.Fatal("explicit wait/stop/completion reopened")
				}
				return
			}
			if len(runs) != 1 || runs[0].RunID == "old" || runs[0].Input.Headless == nil || !(*runs[0].Input.Headless) || len(runs[0].Input.Message) != 0 {
				t.Fatalf("continuation lost task or repeated input: %+v", runs)
			}
			if runs[0].ModelRecoveryFrom != "old" {
				t.Fatal("continuation lost its exact failed predecessor")
			}
			if !strings.Contains(string(runs[0].Input.Refs), "task-reference") || runs[0].Input.RoomNote != "keep original context" || runs[0].Input.ModeOverride != "" {
				t.Fatal("continuation lost context or replayed a mode transition")
			}
			restored, err := serviceauth.DecryptRuntimeSecrets(d.key, "s1", runs[0].RunID, runs[0].RuntimeEnv)
			if err != nil || restored.RegistryToken != "test-registry" || restored.RuntimeEnv["APP_SECRET"] != "test-private" {
				t.Fatal("runtime settings were lost")
			}
		})
	}
}

func TestPublicModelSelectionDoesNotBlockStopOnSameSocket(t *testing.T) {
	c, d := chatRuntimeFixture(t)
	ctx := context.Background()
	entered, release := make(chan struct{}), make(chan struct{})
	c.selectModelInput = func(ctx context.Context, _ any, out any) error {
		close(entered)
		select {
		case <-release:
			return json.Unmarshal([]byte(`{"model":"new"}`), out)
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	worker := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/internal/socket/connect" {
			json.NewEncoder(w).Encode(map[string]any{"generation": "fixture", "session": map[string]any{"user_id": "u"}})
			return
		}
		json.NewEncoder(w).Encode(map[string]any{})
	}))
	defer worker.Close()
	options := redis.Options{Addr: d.queue.Client.(*redis.Client).Options().Addr}
	gateway, err := socketiogateway.New(ctx, &options, []string{worker.URL}, nil, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "u"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer gateway.Close()
	defer close(release)
	gateway.ConfigureBusiness(c.handlers())
	gateway.ConfigureSession(nil, nil, &options)
	server := httptest.NewServer(gateway.Handler())
	defer server.Close()
	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/socket.io/?EIO=4&transport=websocket", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	conn.ReadMessage()
	conn.WriteMessage(websocket.TextMessage, []byte(`40{}`))
	conn.ReadMessage()
	conn.WriteMessage(websocket.TextMessage, []byte(`421["chat:model",{"session_id":"s1","model":"new"}]`))
	select {
	case <-entered:
	case <-time.After(2 * time.Second):
		t.Fatal("model selection not dispatched")
	}
	conn.WriteMessage(websocket.TextMessage, []byte(`422["chat:stop",{"session_id":"s1"}]`))
	_, frame, err := conn.ReadMessage()
	if err != nil || !strings.HasPrefix(string(frame), "432[") || !strings.Contains(string(frame), "idle") {
		t.Fatalf("selection blocked stop: %s %v", frame, err)
	}
}

func TestPublicHistoryDoesNotExposeRecoveryEnvelope(t *testing.T) {
	entry := sessions.Entry{Kind: "run_start", Extra: map[string]json.RawMessage{"run_spec": json.RawMessage(`{"private":"spec"}`), "recovery_request": json.RawMessage(`{"runtime_env":"encrypted-secret"}`), "run_id": json.RawMessage(`"r"`)}}
	visible := displayHistoryEntry(entry)
	if visible.Extra["recovery_request"] != nil || visible.Extra["run_spec"] != nil || visible.Extra["run_id"] == nil {
		t.Fatal("public history exposes private recovery input")
	}
	if entry.Extra["recovery_request"] == nil {
		t.Fatal("redaction mutated durable input")
	}
}

func TestRunnerModelChoiceHTTPUsesCurrentOwnedSession(t *testing.T) {
	c, _ := chatRuntimeFixture(t)
	db := c.business.store.DB
	if _, err := db.Exec(`ALTER TABLE sessions ADD COLUMN model TEXT`); err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`UPDATE sessions SET model='new-selection' WHERE id='s1'`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerModelChoice(mux, db, false)
	server := httptest.NewServer(mux)
	defer server.Close()
	client, err := serverapi.NewGateway(server.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	selected, err := client.ModelChoice(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "u"})
	if err != nil || selected != "new-selection" {
		t.Fatalf("current choice: %q %v", selected, err)
	}
	if _, err = client.ModelChoice(context.Background(), serverapi.Lookup{SessionID: "s1", UserID: "other"}); err == nil {
		t.Fatal("cross-user model read accepted")
	}
}

func TestSelectModelRequiresOwnerBeforeChangingSettings(t *testing.T) {
	c, _ := chatRuntimeFixture(t)
	c.business.access = func(context.Context, string, string) (string, error) { return "viewer", nil }
	c.selectModelInput = func(context.Context, any, any) error { t.Fatal("viewer changed model"); return nil }
	result, err := c.selectModelNow(context.Background(), socketiogateway.Identity{UserID: "other"}, []any{map[string]any{"session_id": "s1", "model": "new"}})
	if err != nil || result.(map[string]any)["status"] != "error" {
		t.Fatal("owner boundary missing")
	}
}
