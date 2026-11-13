package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type manualStopServer struct{ spec serverapi.RunSpec }

func (s manualStopServer) PrepareRun(context.Context, serverapi.Lookup) (serverapi.PreparedRun, error) {
	spec := s.spec
	spec.SystemPrompt = "system"
	return serverapi.PreparedRun{Spec: spec}, nil
}
func (s manualStopServer) ValidateSession(context.Context, serverapi.Lookup) error {
	return nil
}
func (s manualStopServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	return nil
}
func (s manualStopServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{}, nil
}
func (s manualStopServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return nil, nil
}
func (s manualStopServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "system", nil
}
func (s manualStopServer) CommitWorkspaceChange(context.Context, serverapi.Lookup, string) error {
	return nil
}

type manualStopModel struct {
	entered chan struct{}
	calls   int
}

func (m *manualStopModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	close(m.entered)
	<-ctx.Done()
	return llm.Message{}, ctx.Err()
}

// Public Python Socket/REST stop supplies the only cancellation. The state
// query, Redis command, runner control pump and terminal projection are real.
func TestManualPublicStopFixture(t *testing.T) {
	ready := os.Getenv("BLADE_MANUAL_STOP_READY")
	if ready == "" {
		t.Skip("enabled by the public manual stop process test")
	}
	c, writes := finalizationFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := c.DB.Exec(`ALTER TABLE sessions ADD COLUMN replay_state TEXT`); err != nil {
		t.Fatal(err)
	}
	if err := writes.Queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	w, err := writes.Open(ctx, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for i, raw := range []string{`{"role":"user","content":"old task"}`, `{"role":"assistant","content":"old answer"}`, `{"role":"user","content":"latest task"}`} {
		id := []string{"u1", "a1", "u2"}[i]
		parent := []string{"", "u1", "a1"}[i]
		if _, err = w.Append(ctx, sessions.Entry{Kind: "message", ID: id, ParentID: parent, LoopName: "root", Message: json.RawMessage(raw)}); err != nil {
			t.Fatal(err)
		}
	}
	if err = w.Close(); err != nil {
		t.Fatal(err)
	}
	model := &manualStopModel{entered: make(chan struct{})}
	engine := loop.Engine{NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		panic("manual compaction must not prepare tools")
	}, Redis: writes.Queue, Workspace: c.Workspace, RunnerID: "runner", UserLimit: 1, Model: model, Server: manualStopServer{serverapi.RunSpec{SessionID: "s1", UserID: "alice", MaxTurns: 1, CompactionRatio: .75, Provider: serverapi.Provider{Model: "test", ContextWindow: 128000}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","start_reason":"manual-compaction"}`)}}}
	if _, err = writes.Queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "manual", Kind: "start", Input: &runner.ChatInput{StartReason: "manual-compaction"}}); err != nil {
		t.Fatal(err)
	}
	claims, err := writes.Queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	done := make(chan error, 1)
	go func() { done <- engine.Run(ctx, claims[0]) }()
	select {
	case <-model.entered:
	case err := <-done:
		t.Fatalf("ended before model: %v", err)
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	// Public stop reads claimed queue inputs before the active maintenance run.
	if _, err = c.DB.Exec(`CREATE TABLE queued_chat_messages(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,client_request_id TEXT,position INTEGER NOT NULL,content TEXT NOT NULL,version INTEGER NOT NULL,status TEXT NOT NULL,target_run_id TEXT,execution_id TEXT,error TEXT,input_kind TEXT,received_at TEXT,time_zone TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(session_id,client_request_id))`); err != nil {
		t.Fatal(err)
	}
	if _, err = c.DB.Exec(`CREATE TABLE prepared_chat_requests(session_id TEXT NOT NULL,client_request_id TEXT NOT NULL,item_id TEXT NOT NULL,payload TEXT NOT NULL,PRIMARY KEY(session_id,client_request_id))`); err != nil {
		t.Fatal(err)
	}
	mux := http.NewServeMux()
	registerRunnerStateHandler(mux, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, false)
	(&chatRuntime{business: queueBusiness{store: chatqueue.Store{DB: c.DB}, workspace: c.Workspace, control: func(ctx context.Context, sid string) (runnerControlState, error) {
		return readRunnerControlState(ctx, c.Workspace, testRootMetadataReader(c.Workspace), c.DB, false, runnerStateRequest{SessionID: sid})
	}}, queue: writes.Queue}).registerInternal(mux)
	api := httptest.NewServer(runnerServiceAuth([]byte("kkkkkkkkkkkkkkkkkkkkkkkkkkkkkkkk"), mux))
	defer api.Close()
	data, _ := json.Marshal(map[string]string{"url": api.URL, "redis": writes.Queue.Client.(*redis.Client).Options().Addr})
	if err = os.WriteFile(ready, data, 0600); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-ctx.Done():
		t.Fatal("public stop did not settle compaction")
	}
	reader := RunnerLogReader{Workspace: c.Workspace, SessionID: "s1"}
	records, err := reader.Read(context.Background(), 0)
	if err != nil {
		t.Fatal(err)
	}
	// Stream records own notifications; terminal fields belong to durable history.
	history, err := sessions.ReadRootMetadataAt(c.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	ended := 0
	for _, entry := range history.Entries {
		if entry.Kind != "run_end" {
			continue
		}
		ended++
		var status string
		var compactionRun bool
		_ = json.Unmarshal(entry.Extra["status"], &status)
		_ = json.Unmarshal(entry.Extra["compaction_run"], &compactionRun)
		if status != "interrupted" || !compactionRun {
			t.Fatalf("end=%v", entry)
		}
	}
	aborted := 0
	for _, record := range records {
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] == "chat:start" || event["type"] == "chat:end" {
				t.Fatal("manual stop changed business lifecycle")
			}
			if event["type"] != "log:notification" {
				continue
			}
			inner := event["payload"].(map[string]any)["event"].(map[string]any)
			if inner["type"] == "compaction:abort" {
				aborted++
				if inner["payload"].(map[string]any)["run_id"] != "manual" {
					t.Fatal(inner)
				}
			}
		}
	}
	if aborted != 1 || ended != 1 || model.calls != 1 {
		t.Fatalf("aborts=%d ends=%d model=%d", aborted, ended, model.calls)
	}
}
