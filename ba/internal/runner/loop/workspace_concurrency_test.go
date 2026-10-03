package loop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/redis/go-redis/v9"
)

type sharedWorkspaceServer struct {
	fakeServer
	cwd string
}

func (s sharedWorkspaceServer) GetRunSpec(_ context.Context, l serverapi.Lookup) (serverapi.RunSpec, error) {
	spec := s.spec
	spec.SessionID = l.SessionID
	spec.UserID = l.UserID
	spec.CWD = s.cwd
	spec.Raw, _ = json.Marshal(map[string]any{"session_id": l.SessionID, "user_id": l.UserID, "mode": "executing"})
	return spec, nil
}

type barrierRunModel struct {
	entered chan struct{}
	release chan struct{}
}

func (m barrierRunModel) Complete(ctx context.Context, _ llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.entered <- struct{}{}
	select {
	case <-ctx.Done():
		return llm.Message{}, ctx.Err()
	case <-m.release:
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
}
func newConcurrencyQueue(t *testing.T) (runner.Redis, string) {
	t.Helper()
	workspace := t.TempDir()
	redisServer := miniredis.RunT(t)
	q := runner.Redis{Client: redis.NewClient(&redis.Options{Addr: redisServer.Addr()})}
	t.Cleanup(func() { q.Client.Close() })
	if err := q.Init(context.Background()); err != nil {
		t.Fatal(err)
	}
	return q, workspace
}
func concurrencyClaim(t *testing.T, q runner.Redis, workspace, sid, rid string) runner.PendingRun {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(workspace, sid, "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, sid, ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := q.SubmitRun(context.Background(), runner.RunRequest{SessionID: sid, UserID: "alice", RunID: rid, Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"go"`)}}); err != nil {
		t.Fatal(err)
	}
	claims, err := q.ClaimNew(context.Background(), "runner", 1)
	if err != nil || len(claims) != 1 {
		t.Fatal(err)
	}
	return claims[0]
}
func TestSharedWorkspaceSessionsRunConcurrently(t *testing.T) {
	q, workspace := newConcurrencyQueue(t)
	first := concurrencyClaim(t, q, workspace, "first", "r1")
	second := concurrencyClaim(t, q, workspace, "second", "r2")
	model := barrierRunModel{entered: make(chan struct{}, 2), release: make(chan struct{})}
	shared := filepath.Join(workspace, "shared")
	service := sharedWorkspaceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox", MaxTurns: 1}}, cwd: shared}
	var mu sync.Mutex
	var cwd []string
	engine := &Engine{Redis: q, Server: service, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 2, NewTools: func(_ context.Context, s serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
		mu.Lock()
		cwd = append(cwd, s.CWD)
		mu.Unlock()
		return &fakeTool{}, nil
	}}
	done := make(chan error, 2)
	go func() { done <- engine.Run(context.Background(), first) }()
	go func() { done <- engine.Run(context.Background(), second) }()
	for range 2 {
		select {
		case <-model.entered:
		case <-time.After(2 * time.Second):
			close(model.release)
			t.Fatal("shared workspace incorrectly serialized independent sessions")
		}
	}
	close(model.release)
	for range 2 {
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	if len(cwd) != 2 || cwd[0] != shared || cwd[1] != shared {
		t.Fatalf("workspace binding changed: %v", cwd)
	}
}
func TestSameSessionCannotRunTwoClaimsAtOnce(t *testing.T) {
	q, workspace := newConcurrencyQueue(t)
	first := concurrencyClaim(t, q, workspace, "session", "r1")
	second := concurrencyClaim(t, q, workspace, "session", "r2")
	model := barrierRunModel{entered: make(chan struct{}, 2), release: make(chan struct{})}
	service := sharedWorkspaceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox", MaxTurns: 1}}, cwd: filepath.Join(workspace, "shared")}
	engine := &Engine{Redis: q, Server: service, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 2, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return &fakeTool{}, nil
	}}
	done := make(chan error, 1)
	go func() { done <- engine.Run(context.Background(), first) }()
	select {
	case <-model.entered:
	case err := <-done:
		t.Fatalf("first run exited before model: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("first run never reached model")
	}
	if err := engine.Run(context.Background(), second); !errors.Is(err, sessions.ErrHistoryBusy) {
		close(model.release)
		t.Fatalf("parallel claim was not rejected by actual file lock: %v", err)
	}
	close(model.release)
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	if err := engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
}

func TestStopDuringPreparationKeepsOwnershipAndReleasesForNextRun(t *testing.T) {
	q, workspace := newConcurrencyQueue(t)
	first := concurrencyClaim(t, q, workspace, "session", "r1")
	second := concurrencyClaim(t, q, workspace, "session", "r2")
	service := sharedWorkspaceServer{fakeServer: fakeServer{spec: serverapi.RunSpec{Mode: "executing", RuntimeType: "sandbox", MaxTurns: 1}}, cwd: filepath.Join(workspace, "shared")}
	model := &transitionModel{}
	preparing, release := make(chan struct{}), make(chan struct{})
	calls := 0
	engine := &Engine{Redis: q, Server: service, Model: model, Workspace: workspace, RunnerID: "runner", UserLimit: 2, NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		calls++
		if calls == 1 {
			close(preparing)
			<-release
		}
		return &fakeTool{}, nil
	}}
	done := make(chan error, 1)
	go func() { done <- engine.Run(context.Background(), first) }()
	select {
	case <-preparing:
	case err := <-done:
		t.Fatalf("preparation exited: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("preparation did not start")
	}
	if err := engine.Run(context.Background(), second); !errors.Is(err, sessions.ErrHistoryBusy) {
		close(release)
		t.Fatalf("second request entered during preparation: %v", err)
	}
	if _, err := q.SendCommand(context.Background(), "session", runner.Command{ID: "stop-first", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"r1"}`)}); err != nil {
		close(release)
		t.Fatal(err)
	}
	close(release)
	select {
	case err := <-done:
		if err != nil && !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("stopped preparation retained ownership")
	}
	if model.calls != 0 {
		t.Fatalf("stopped run executed model %d times", model.calls)
	}
	history, err := sessions.ReadRootMetadataAt(workspace, "session")
	if err != nil {
		t.Fatal(err)
	}
	if control := sessions.ActiveBusinessRun(history); control == nil || sessions.BusinessRunStatus(*control) != "interrupted" {
		t.Fatalf("stopped run lacks authoritative interruption: %+v", control)
	}
	if err = engine.Run(context.Background(), second); err != nil {
		t.Fatal(err)
	}
	if model.calls != 1 {
		t.Fatalf("next run was not accepted after stop: %d", model.calls)
	}
}
