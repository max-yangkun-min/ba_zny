package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"reflect"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/redis/go-redis/v9"
)

type handoffServer struct {
	childServer
	env            map[string]string
	storeEnv       map[string]string
	credentials    int
	failPath       string
	lookups        []serverapi.Lookup
	contextLookups []serverapi.Lookup
	fileSnapshots  int
}

func (s *handoffServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	s.fileSnapshots++
	return nil
}
func (s *handoffServer) GetRunSpec(ctx context.Context, lookup serverapi.Lookup) (serverapi.RunSpec, error) {
	s.lookups = append(s.lookups, lookup)
	if s.failPath == "run-spec" {
		return serverapi.RunSpec{}, &serverapi.StatusError{Code: 503}
	}
	return s.childServer.GetRunSpec(ctx, lookup)
}
func (s *handoffServer) LoadContextAtoms(ctx context.Context, lookup serverapi.Lookup) ([]serverapi.Atom, error) {
	s.contextLookups = append(s.contextLookups, lookup)
	return s.childServer.LoadContextAtoms(ctx, lookup)
}

func (s *handoffServer) ResolveToolEnv(_ context.Context, lookup serverapi.Lookup) (map[string]string, error) {
	if s.failPath == "tool-env" {
		return nil, &serverapi.StatusError{Code: 503}
	}
	s.env = lookup.RuntimeEnv
	if lookup.RuntimeEnv == nil {
		return s.storeEnv, nil
	}
	return lookup.RuntimeEnv, nil
}
func (s *handoffServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	if s.failPath == "credential" {
		return serverapi.Credential{}, &serverapi.StatusError{Code: 503}
	}
	s.credentials++
	return serverapi.Credential{LLMAPIBase: "http://llm", LLMAPIKey: "fresh"}, nil
}

type handoffModel struct {
	fakeModel
	engine  *Engine
	atModel bool
}

func (m *handoffModel) Complete(ctx context.Context, request llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if m.atModel && m.calls == 0 {
		m.engine.BeginDrain()
	}
	return m.fakeModel.Complete(ctx, request, delta)
}

type handoffTool struct {
	fakeTool
	engine *Engine
	atTool bool
}

func (tool *handoffTool) Call(ctx context.Context, loop, name, id string, args map[string]any) ToolResult {
	if tool.atTool {
		tool.engine.BeginDrain()
	}
	if ctx.Err() != nil {
		panic("drain cancelled the tool")
	}
	return tool.fakeTool.Call(ctx, loop, name, id, args)
}

func TestHandoffRestoresSameRunAndFrozenConfig(t *testing.T) {
	for _, phase := range []string{"llm", "tool", "omitted-env", "empty-env", "registry-fallback", "file-checkpoints"} {
		t.Run(phase, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			key := bytes.Repeat([]byte{7}, 32)
			engine.ServiceKey = key
			server := &handoffServer{childServer: engine.Server.(childServer)}
			server.spec.ToolNames = map[string]string{"Bash": "Bash"}
			server.spec.Model = "frozen-model"
			server.spec.ClientRequestID = "channel-request"
			server.spec.StartReason = "ask-user-resume"
			server.spec.FileCheckpointsEnabled = phase == "file-checkpoints"
			frozenRefs := json.RawMessage(`[{"topic_id":"topic","path":"报告.md"}]`)
			frozenNote := json.RawMessage(`{"refs":[{"topic_id":"topic","path":"报告.md"}],"content":"frozen asset metadata"}`)
			server.spec.TopicAssetRefs, server.spec.TopicAssetNote = frozenRefs, frozenNote
			server.spec.Raw, _ = json.Marshal(server.spec)
			engine.Server = server
			model := &handoffModel{engine: engine, atModel: phase != "tool"}
			tool := &handoffTool{engine: engine, atTool: phase == "tool"}
			engine.Model = model
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return tool, nil
			}
			env := map[string]string{"seat_ip": "192.0.2.2", "API_KEY": "runtime-secret", "APP_BIN": "中文"}
			if phase == "omitted-env" {
				env = nil
			} else if phase == "empty-env" {
				env = map[string]string{}
			}
			expectedToolEnv := env
			if env == nil {
				server.storeEnv = map[string]string{"API_KEY": "stale-worker-secret"}
				expectedToolEnv = map[string]string{}
			}
			registryToken := ""
			if phase == "registry-fallback" {
				registryToken = "run-only-registry-bearer"
			}
			var encrypted string
			if env != nil {
				var err error
				encrypted, err = serviceauth.EncryptRuntimeSecrets(key, "s1", "r1", serviceauth.RuntimeSecrets{RuntimeEnv: env, RegistryToken: registryToken})
				if err != nil {
					t.Fatal(err)
				}
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start", RuntimeEnv: encrypted, Input: &runner.ChatInput{Message: json.RawMessage(`"start"`)}})
			startsBefore := chatStartsBySource(t)["ui"]
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			if got := chatStartsBySource(t)["ui"]; got != startsBefore+1 {
				t.Fatalf("initial run started metric=%v, want %v", got, startsBefore+1)
			}
			if phase == "file-checkpoints" && server.fileSnapshots != 1 {
				t.Fatal("handoff took an end snapshot")
			}
			if model.calls != 1 || tool.calls != 1 {
				t.Fatalf("old runner calls: %d/%d", model.calls, tool.calls)
			}
			resumes, err := queue.ClaimNew(context.Background(), "runner-2", 1)
			if err != nil || len(resumes) != 1 {
				t.Fatalf("resume: %v %v", resumes, err)
			}
			resume := resumes[0]
			if resume.Request.Kind != "resume" || resume.Request.RunID != "r1" || resume.Request.HandoffLogSeq == 0 {
				t.Fatalf("bad resume: %+v", resume)
			}
			if resume.Request.RuntimeEnv == "" {
				t.Fatal("handoff omitted explicit credential envelope")
			}
			raw, _ := json.Marshal(resume.Request)
			if bytes.Contains([]byte(resume.Request.RuntimeEnv), []byte("runtime-secret")) {
				t.Fatal("secret transported in plaintext")
			}
			if registryToken != "" {
				if encrypted == resume.Request.RuntimeEnv {
					t.Fatal("handoff reused ciphertext nonce")
				}
				secrets, err := serviceauth.DecryptRuntimeSecrets(key, "s1", "r1", resume.Request.RuntimeEnv)
				if err != nil || secrets.RegistryToken != registryToken {
					t.Fatal("handoff lost request credential", err)
				}
				if bytes.Contains(raw, []byte(registryToken)) {
					t.Fatal("credential entered Redis payload")
				}
			}
			// A fresh server config must not replace the run snapshot.
			server.spec.Model = "changed-model"
			server.spec.TopicAssetRefs = json.RawMessage(`[]`)
			server.spec.TopicAssetNote = json.RawMessage(`{"refs":[],"content":"changed asset metadata"}`)
			server.spec.MaxTurns = 100
			server.spec.SandboxAddress, server.spec.ContainerID, server.spec.DaemonID = "new-address", "new-container", "new-daemon"
			// Each preparation failure leaves the delivery, lock and lease untouched.
			for _, path := range []string{"run-spec", "credential", "tool-env"} {
				server.failPath = path
				var pending *PreclaimError
				if err := engine.Run(context.Background(), resume); !errors.As(err, &pending) {
					t.Fatalf("%s failure: %v", path, err)
				}
				if size := queue.Client.XLen(context.Background(), "runs:pending").Val(); size != 1 {
					t.Fatalf("delivery lost: %d", size)
				}
				if exists := queue.Client.Exists(context.Background(), "sess:s1:lease").Val(); exists != 0 {
					t.Fatal("query acquired lease")
				}
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal("query retained lock", err)
				}
				writer.Close()
			}
			server.failPath = ""
			// Sandbox dial errors and daemon EnsureRunning errors can have
			// different shapes; both are retryable before claiming the run.
			for _, failure := range []error{context.DeadlineExceeded, errors.New("daemon temporarily unavailable")} {
				engine.NewTools = func(ctx context.Context, _ serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
					if CWDStateFromContext(ctx) == nil || PlanMutexFromContext(ctx) == nil {
						t.Fatal("execution opened without shared run context")
					}
					return nil, failure
				}
				var pending *PreclaimError
				if err := engine.Run(context.Background(), resume); !errors.As(err, &pending) || !errors.Is(err, failure) {
					t.Fatalf("execution failure: %v", err)
				}
				if queue.Client.XLen(context.Background(), "runs:pending").Val() != 1 || queue.Client.XPending(context.Background(), "runs:pending", "runners").Val().Count != 1 {
					t.Fatal("execution failure acknowledged resume")
				}
				if queue.Client.Exists(context.Background(), "sess:s1:lease").Val() != 0 {
					t.Fatal("execution failure acquired lease")
				}
				writer, err := sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal("execution failure retained lock", err)
				}
				writer.Close()
				history, err := sessions.ReadRootHistoryAt(workspace, "s1")
				if err != nil {
					t.Fatal(err)
				}
				for _, entry := range history.Entries {
					if entry.Kind == "run_end" {
						t.Fatal("execution failure ended the run")
					}
				}
			}
			resumed := &Engine{Redis: queue, Server: server, Model: model, NewTools: func(_ context.Context, spec serverapi.RunSpec, credential serverapi.Credential, received map[string]string) (Tool, error) {
				if spec.SandboxAddress != "new-address" || spec.ContainerID != "new-container" || spec.DaemonID != "new-daemon" || spec.Model != "frozen-model" || spec.MaxTurns != 5 || credential.LLMAPIKey != "fresh" || !reflect.DeepEqual(received, expectedToolEnv) {
					t.Errorf("restore: model=%s turns=%d env=%v", spec.Model, spec.MaxTurns, received)
				}
				if !bytes.Equal(spec.TopicAssetRefs, frozenRefs) || !bytes.Equal(spec.TopicAssetNote, frozenNote) {
					t.Errorf("handoff replaced the frozen topic selection: refs=%s note=%s", spec.TopicAssetRefs, spec.TopicAssetNote)
				}
				return tool, nil
			}, ServiceKey: key, Workspace: workspace, RunnerID: "runner-2", UserLimit: 2}
			if err := resumed.Run(context.Background(), resume); err != nil {
				t.Fatal(err)
			}
			if phase == "file-checkpoints" && server.fileSnapshots != 2 {
				t.Fatal("resume duplicated the opening snapshot or missed the final one")
			}
			if !reflect.DeepEqual(server.env, expectedToolEnv) {
				t.Fatal("resume resolver did not preserve the explicit run environment")
			}
			for _, lookup := range server.lookups[1:] {
				var input runner.ChatInput
				if err := json.Unmarshal(lookup.Input, &input); err != nil {
					t.Fatal(err)
				}
				if input.ClientRequestID != "channel-request" || input.StartReason != "ask-user-resume" || input.ModelOverride != "frozen-model" {
					t.Fatalf("lost frozen input: %+v", input)
				}
			}
			if len(server.contextLookups) != 4 {
				t.Fatalf("context loads=%d, want initial, preclaim retry attempts, and resumed", len(server.contextLookups))
			}
			for _, lookup := range append(server.lookups, server.contextLookups...) {
				if lookup.RegistryToken != registryToken {
					t.Fatal("run query lost scoped registry credential")
				}
			}
			credentialHistory, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			log, _ := json.Marshal(credentialHistory)
			if registryToken != "" && bytes.Contains(log, []byte(registryToken)) {
				t.Fatal("registry credential entered history")
			}
			for _, lookup := range append(server.lookups[1:], server.contextLookups...) {
				var input runner.ChatInput
				if err := json.Unmarshal(lookup.Input, &input); err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(input.TopicAssetRefs, frozenRefs) || !bytes.Equal(input.TopicAssetNote, frozenNote) {
					t.Fatalf("context/prepare lost frozen assets: refs=%s note=%s", input.TopicAssetRefs, input.TopicAssetNote)
				}
			}
			entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
			if err != nil {
				t.Fatal(err)
			}
			var starts, ends int
			var indices []int
			for _, entry := range entries {
				if entry.Kind == "run_start" {
					starts++
				}
				if entry.Kind == "run_end" {
					ends++
				}
				if entry.Kind == "step_start" {
					var state sessions.StepBoundary
					raw, _ := json.Marshal(entry.Extra)
					_ = json.Unmarshal(raw, &state)
					indices = append(indices, state.StepIndex)
					if state.RunID != "r1" || state.TurnLimit != 5 {
						t.Fatalf("continuity: %+v", state)
					}
				}
			}
			if starts != 1 || ends != 1 || !reflect.DeepEqual(indices, []int{0, 1}) || model.calls != 2 || tool.calls != 1 || server.credentials != 5 {
				t.Fatalf("starts=%d ends=%d steps=%v models=%d tools=%d credentials=%d", starts, ends, indices, model.calls, tool.calls, server.credentials)
			}
			// A second copy of the handoff must only acknowledge it.
			if err := resumed.Run(context.Background(), resume); err != nil {
				t.Fatal(err)
			}
			if model.calls != 2 || server.credentials != 5 {
				t.Fatal("duplicate resumed")
			}
			if got := chatStartsBySource(t)["ui"]; got != startsBefore+1 {
				t.Fatalf("handoff/resume duplicated started metric: %v, want %v", got, startsBefore+1)
			}
		})
	}
}

func TestResumeWaitsForLiveOldLock(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	claim := runner.PendingRun{Request: runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "resume"}}
	err = engine.Run(context.Background(), claim)
	var pending *PreclaimError
	if !errors.As(err, &pending) {
		t.Fatalf("lock contention became terminal: %v", err)
	}
	if err := queue.Heartbeat(context.Background(), "new"); err != nil {
		t.Fatal(err)
	}
	// P4's claimant registry check, rather than idle duration, prevents takeover.
	if _, err := queue.SubmitRun(context.Background(), claim.Request); err != nil {
		t.Fatal(err)
	}
	if _, err := queue.ClaimNew(context.Background(), "new", 1); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimStale(context.Background(), "other", 0*time.Second, 10)
	if err != nil || len(claims) != 0 {
		t.Fatalf("live waiting claimant stolen: %v %v", claims, err)
	}
}

// A child stays in the old process until its result is paired with the parent call.
func TestDrainWaitsForChildBeforeHandoff(t *testing.T) {
	engine, queue, workspace, model := childRunFixture(t, false)
	engine.ServiceKey = bytes.Repeat([]byte{3}, 32)
	server := engine.Server.(childServer)
	server.spec.Raw, _ = json.Marshal(server.spec)
	engine.Server = server
	entered, release := make(chan struct{}), make(chan struct{})
	engine.Model = &drainingChildModel{childModel: model, entered: entered, release: release}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	done := make(chan error, 1)
	go func() { done <- engine.Run(context.Background(), claim) }()
	select {
	case <-entered:
	case <-time.After(3 * time.Second):
		t.Fatal("child never entered")
	}
	engine.BeginDrain()
	if count, err := queue.Client.XLen(context.Background(), "runs:pending").Result(); err != nil || count != 0 {
		t.Fatalf("handoff before child finished: %d %v", count, err)
	}
	select {
	case err := <-done:
		t.Fatalf("drain ended child: %v", err)
	default:
	}
	close(release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("child drain hung")
	}
	resumes, err := queue.ClaimNew(context.Background(), "runner-2", 1)
	if err != nil || len(resumes) != 1 {
		t.Fatalf("resume: %v %v", resumes, err)
	}
	next := &Engine{Redis: queue, Server: server, Model: model, NewTools: engine.NewTools, Workspace: workspace, RunnerID: "runner-2", UserLimit: 2, ServiceKey: engine.ServiceKey}
	if err := next.Run(context.Background(), resumes[0]); err != nil {
		t.Fatal(err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	var children, childEnds, starts int
	for _, entry := range entries {
		if entry.Kind == "loop_started" {
			children++
		}
		if entry.Kind == "loop_ended" {
			childEnds++
		}
		if entry.Kind == "run_start" {
			starts++
		}
	}
	if children != 1 || childEnds != 1 || starts != 1 {
		t.Fatalf("child rerun: %d %d starts=%d", children, childEnds, starts)
	}
}

type drainingChildModel struct {
	*childModel
	entered, release chan struct{}
}

func (m *drainingChildModel) Complete(ctx context.Context, req llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if len(req.Messages) > 0 {
		first, _ := req.Messages[0].(map[string]any)
		if first["content"] == "child prompt" {
			close(m.entered)
			select {
			case <-m.release:
			case <-ctx.Done():
				return llm.Message{}, ctx.Err()
			}
		}
	}
	return m.childModel.Complete(ctx, req, delta)
}

func TestServeExitsConsumerBeforePublishingItsResume(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	server := engine.Server.(childServer)
	server.spec.ToolNames = map[string]string{"Bash": "Bash"}
	server.spec.Raw, _ = json.Marshal(server.spec)
	engine.Server = server
	engine.ServiceKey = bytes.Repeat([]byte{9}, 32)
	model := &serveGateModel{entered: make(chan struct{}), release: make(chan struct{})}
	engine.Model = model
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return &fakeTool{}, nil
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- engine.Serve(ctx) }()
	_, err := queue.SubmitRun(context.Background(), runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-model.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("model not started")
	}
	cancel()
	deadline := time.After(3 * time.Second)
	for !engine.draining.Load() {
		select {
		case <-deadline:
			t.Fatal("consumer did not exit")
		case <-time.After(time.Millisecond):
		}
	}
	close(model.release)
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("drain stuck")
	}
	alive, err := queue.RunnerAlive(context.Background(), engine.RunnerID)
	if err != nil || alive {
		t.Fatalf("drained runner is still registered: %v %v", alive, err)
	}
	resumes, err := queue.ClaimNew(context.Background(), "new", 1)
	if err != nil || len(resumes) != 1 || resumes[0].Reclaimed || resumes[0].Request.Kind != "resume" {
		t.Fatalf("old consumer took its handoff: %v %v", resumes, err)
	}
}

type serveGateModel struct {
	fakeModel
	entered, release chan struct{}
}

func (m *serveGateModel) Complete(ctx context.Context, request llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if m.calls == 0 {
		close(m.entered)
		select {
		case <-m.release:
		case <-ctx.Done():
			return llm.Message{}, ctx.Err()
		}
	}
	return m.fakeModel.Complete(ctx, request, delta)
}

func TestResumeRetriesLiveLeaseAfterOldLockReleased(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx := context.Background()
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	start, _ := sessions.RunStartEntry("r1", json.RawMessage(`{"session_id":"s1","user_id":"alice"}`))
	if _, err := writer.Append(ctx, start); err != nil {
		t.Fatal(err)
	}
	step, _ := sessions.StepEntry("step_end", sessions.StepBoundary{RunID: "r1", StepIndex: 0, TurnLimit: 5})
	boundary, err := writer.Append(ctx, step)
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	if err := queue.Heartbeat(ctx, "old"); err != nil {
		t.Fatal(err)
	}
	lease := runner.Lease{Redis: queue, SessionID: "s1", RunnerID: "old", UserID: "alice"}
	if err := lease.Acquire(ctx, 2); err != nil {
		t.Fatal(err)
	}
	defer lease.Release(ctx)
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "resume", HandoffLogSeq: boundary.LogSeq})
	err = engine.Run(ctx, claim)
	var pending *PreclaimError
	if !errors.As(err, &pending) || !errors.Is(err, runner.ErrLeaseHeld) {
		t.Fatalf("live lease gap became terminal: %v", err)
	}
	entries, err := sessions.Read(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"))
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Kind == "run_end" {
			t.Fatal("wait wrote run_end")
		}
	}
}

type pendingServeServer struct {
	childServer
	cancel context.CancelFunc
	seen   chan struct{}
}

func (s pendingServeServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	close(s.seen)
	s.cancel()
	return serverapi.RunSpec{}, &serverapi.StatusError{Code: 503}
}

func TestDrainReturnsUnstartedClaim(t *testing.T) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	server := pendingServeServer{childServer: engine.Server.(childServer), cancel: cancel, seen: make(chan struct{})}
	engine.Server = server
	engine.ServiceKey = make([]byte, 32)
	ciphertext, err := serviceauth.EncryptRuntimeSecrets(engine.ServiceKey, "s1", "r1", serviceauth.RuntimeSecrets{RegistryToken: "request-bearer"})
	if err != nil {
		t.Fatal(err)
	}
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start", Input: &runner.ChatInput{ClientRequestID: "channel-id"}, RuntimeEnv: ciphertext}
	oldID, err := queue.SubmitRun(context.Background(), request)
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { done <- engine.Serve(ctx) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("drain stuck")
	}
	select {
	case <-server.seen:
	default:
		t.Fatal("query did not run")
	}
	claims, err := queue.ClaimNew(context.Background(), "new", 10)
	if err != nil || len(claims) != 1 || claims[0].ID == oldID || claims[0].Reclaimed || !reflect.DeepEqual(claims[0].Request, request) {
		t.Fatalf("delivery not returned unchanged: %+v %v", claims, err)
	}
	if pending := queue.Client.XPending(context.Background(), "runs:pending", "runners").Val(); pending.Count != 1 {
		t.Fatalf("old delivery still pending: %+v", pending)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" || entry.Kind == "run_end" {
			t.Fatal("unstarted run changed history")
		}
	}
}

type cancelClaimClient struct {
	redis.UniversalClient
	cancel context.CancelFunc
}

func (c cancelClaimClient) XReadGroup(ctx context.Context, args *redis.XReadGroupArgs) *redis.XStreamSliceCmd {
	result := c.UniversalClient.XReadGroup(ctx, args)
	if _, err := result.Result(); err == nil {
		c.cancel()
	}
	return result
}

func TestDrainReturnsBatchReceivedAfterCancellation(t *testing.T) {
	engine, queue, _, _ := childRunFixture(t, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	engine.Redis.Client = cancelClaimClient{UniversalClient: queue.Client, cancel: cancel}
	request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"}
	for range 3 {
		if _, err := queue.SubmitRun(context.Background(), request); err != nil {
			t.Fatal(err)
		}
	}
	if err := engine.Serve(ctx); err != nil {
		t.Fatal(err)
	}
	if pending := queue.Client.XPending(context.Background(), "runs:pending", "runners").Val(); pending.Count != 0 {
		t.Fatalf("cancelled batch stayed pending: %+v", pending)
	}
	claims, err := queue.ClaimNew(context.Background(), "new", 10)
	if err != nil || len(claims) != 3 {
		t.Fatalf("batch lost: %+v %v", claims, err)
	}
	for _, claim := range claims {
		if !reflect.DeepEqual(claim.Request, request) || claim.Reclaimed {
			t.Fatalf("changed delivery: %+v", claim)
		}
	}
}
