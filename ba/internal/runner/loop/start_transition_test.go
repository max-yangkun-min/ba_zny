package loop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type transitionServer struct {
	fakeServer
	workspace           string
	preview             serverapi.StartTransition
	previewCalls, files int
	locked              bool
}

func (s *transitionServer) PreviewStartTransition(ctx context.Context, lookup serverapi.Lookup) (serverapi.StartTransition, error) {
	s.previewCalls++
	guard, err := sessions.TryHistoryGuard(s.workspace, lookup.SessionID)
	s.locked = errors.Is(err, sessions.ErrHistoryBusy)
	if guard != nil {
		guard.Close()
	}
	return s.preview, nil
}
func (s *transitionServer) CommitStartFiles(context.Context, serverapi.Lookup) error {
	s.files++
	return nil
}

func (s *transitionServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *transitionServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	content := "directories-before-whatif"
	if s.files > 0 {
		content = "directories-after-whatif"
	}
	return []serverapi.Atom{{Name: "directory-tree", Status: "present", Value: &serverapi.ContextValue{Content: content, Source: map[string]any{"kind": "workspace", "form": "diff", "key": "directories"}}}}, nil
}

type transitionModel struct {
	calls                 int
	sawUpdatedDirectories bool
}

func (m *transitionModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	encoded, _ := json.Marshal(req.Messages)
	m.sawUpdatedDirectories = strings.Contains(string(encoded), "directories-after-whatif")
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

func transitionFixture(t *testing.T) (*Engine, *transitionServer, *transitionModel, runner.PendingRun) {
	t.Helper()
	ctx := context.Background()
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = writer.Append(ctx, sessions.Entry{Kind: "mode_change", ID: "old-mode", Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"from":"executing","to":"planning"}`)}}); err != nil {
		t.Fatal(err)
	}
	writer.Close()
	redisServer := miniredis.RunT(t)
	queue := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	t.Cleanup(func() { queue.Client.Close() })
	if err = queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	var input runner.ChatInput
	if err = json.Unmarshal([]byte(`{"message":"continue","mode_override":"executing","whatif":{"from_step":1}}`), &input); err != nil {
		t.Fatal(err)
	}
	if _, err = queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start", Input: &input}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatal(err)
	}
	service := &transitionServer{workspace: workspace, fakeServer: fakeServer{spec: serverapi.RunSpec{SessionID: "s1", UserID: "alice", Mode: "executing", BranchTip: "old-mode", Message: json.RawMessage(`"continue"`), MaxTurns: 1, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice","mode":"executing","branch_tip":"old-mode"}`)}}, preview: serverapi.StartTransition{FromMode: "planning", ToMode: "planning", BranchTip: "old-mode", Records: []sessions.Entry{{Kind: "mark_deprecated", EntryIDs: []string{"prior-step"}}}}}
	model := &transitionModel{}
	engine := &Engine{Redis: queue, Server: service, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 1, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return &fakeTool{}, nil
	}}
	return engine, service, model, claims[0]
}
func TestStartTransitionCommitsOnlyAfterClaimBeforeUserMessage(t *testing.T) {
	engine, service, model, claim := transitionFixture(t)
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if !model.sawUpdatedDirectories {
		t.Fatal("first model request used the directory snapshot from before what-if")
	}
	history, err := sessions.ReadRootMetadataAt(engine.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	start, change, user := -1, -1, -1
	for i, e := range history.Entries {
		if e.Kind == "run_start" {
			start = i
		}
		if e.Kind == "mode_change" && e.ID != "old-mode" {
			change = i
		}
		var m struct{ Role string }
		json.Unmarshal(e.Message, &m)
		if e.Kind == "message" && m.Role == "user" {
			user = i
		}
	}
	if start < 0 || change <= start || user <= change || !service.locked || service.files != 1 || model.calls != 1 {
		t.Fatalf("invalid boundary start=%d mode=%d user=%d locked=%v files=%d model=%d", start, change, user, service.locked, service.files, model.calls)
	}
}
func TestRejectedAdmissionDoesNotChangeModeHistoryOrArtifacts(t *testing.T) {
	engine, service, model, claim := transitionFixture(t)
	ctx := context.Background()
	if err := engine.Redis.Heartbeat(ctx, "other"); err != nil {
		t.Fatal(err)
	}
	occupied := runner.Lease{Redis: engine.Redis, SessionID: "other-session", RunnerID: "other", UserID: "alice"}
	if err := occupied.Acquire(ctx, 1); err != nil {
		t.Fatal(err)
	}
	if err := engine.Run(ctx, claim); !errors.Is(err, runner.ErrUserLimit) {
		t.Fatalf("expected limit rejection, got %v", err)
	}
	history, err := sessions.ReadRootMetadataAt(engine.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	if len(history.Entries) != 1 || service.previewCalls != 0 || service.files != 0 || model.calls != 0 {
		t.Fatalf("rejected request changed state: %+v preview=%d files=%d model=%d", history.Entries, service.previewCalls, service.files, model.calls)
	}
}

func TestHeadlessWhatIfKeepsPersistedPlanningMode(t *testing.T) {
	engine, service, model, claim := transitionFixture(t)
	var input runner.ChatInput
	if err := json.Unmarshal([]byte(`{"message":"work","headless":true,"whatif":{"from_step":1}}`), &input); err != nil {
		t.Fatal(err)
	}
	claim.Request.Input = &input
	service.preview.ToMode = "planning"
	service.preview.Records = nil
	service.spec.Headless = true
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootMetadataAt(engine.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "mode_change" && entry.ID != "old-mode" {
			t.Fatal("headless changed the persisted planning mode")
		}
	}
	if !service.locked || service.files != 1 || model.calls == 0 {
		t.Fatalf("headless what-if was rejected: locked=%v files=%d calls=%d", service.locked, service.files, model.calls)
	}
}

func TestUnchangedModeSkipsPreview(t *testing.T) {
	engine, service, _, claim := transitionFixture(t)
	claim.Request.Input.ModeOverride = "planning"
	claim.Request.Input.WhatIf = nil
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if service.previewCalls != 0 || service.files != 0 {
		t.Fatalf("unchanged mode called Python: %+v", service)
	}
}

func TestWhatIfWithoutModeOverrideKeepsFilesAndDeprecation(t *testing.T) {
	engine, service, model, claim := transitionFixture(t)
	claim.Request.Input.ModeOverride = ""
	service.spec.Mode = "planning"
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	history, err := sessions.ReadRootMetadataAt(engine.Workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	branch := history.ActiveBranchEntries()
	if sessions.BranchMode(branch) != "planning" || !deprecatedHistoryIDs(branch)["prior-step"] ||
		service.files != 1 || !model.sawUpdatedDirectories {
		t.Fatalf("what-if lost branch facts: mode=%s files=%d directories=%t", sessions.BranchMode(branch), service.files, model.sawUpdatedDirectories)
	}
}
