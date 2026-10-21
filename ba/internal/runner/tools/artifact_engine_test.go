package tools

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/server"
	"github.com/redis/go-redis/v9"
)

type artifactEngineServer struct {
	*serverapi.Client
	spec serverapi.RunSpec
}

func (s artifactEngineServer) ModelChoice(context.Context, serverapi.Lookup) (string, error) {
	return s.spec.Model, nil
}
func (s artifactEngineServer) ResolveModel(context.Context, serverapi.Lookup) (serverapi.ModelConfig, error) {
	return serverapi.ModelConfig{Selection: s.spec.Model, Provider: s.spec.Provider}, nil
}

func (s artifactEngineServer) GetRunSpec(context.Context, serverapi.Lookup) (serverapi.RunSpec, error) {
	return s.spec, nil
}
func (artifactEngineServer) GetExecutionBinding(context.Context, serverapi.Lookup) (serverapi.ExecutionBinding, error) {
	return serverapi.ExecutionBinding{}, nil
}
func (artifactEngineServer) SnapshotSkillFiles(context.Context, serverapi.Lookup, *string) error {
	return nil
}
func (artifactEngineServer) GetCredential(context.Context, serverapi.Lookup) (serverapi.Credential, error) {
	return serverapi.Credential{}, nil
}
func (artifactEngineServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return nil, nil
}
func (artifactEngineServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	return "system", nil
}
func (artifactEngineServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	return nil, nil
}
func (artifactEngineServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	return nil, nil
}

type artifactEngineModel struct {
	calls int
	t     *testing.T
}

func (m *artifactEngineModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls > 1 {
		encoded, _ := json.Marshal(req.Messages)
		if strings.Contains(string(encoded), "_artifact") {
			m.t.Error("artifact presentation leaked into model context")
		}
		return llm.Message{Role: "assistant", Content: "done"}, nil
	}
	var calls []llm.ToolCall
	for _, tc := range []struct {
		id, name string
		args     map[string]any
	}{
		{"write-report", "Write", map[string]any{"path": "reports/report.csv", "content": "item,total\nsales,42\n"}},
		{"edit-report", "Edit", map[string]any{"path": "reports/report.csv", "edits": []any{map[string]any{"old_text": "42", "new_text": "43"}}}},
		{"invalid-write", "Write", map[string]any{"path": "skill_data/SKILL.md", "content": "invalid"}},
	} {
		call := llm.ToolCall{ID: tc.id, Type: "function"}
		call.Function.Name = tc.name
		args, _ := json.Marshal(tc.args)
		call.Function.Arguments = string(args)
		calls = append(calls, call)
	}
	return llm.Message{Role: "assistant", ToolCalls: calls}, nil
}

func artifactRecordNotifications(records []map[string]any) []map[string]any {
	var notifications []map[string]any
	for _, record := range records {
		var events []map[string]any
		for _, event := range record["events"].([]map[string]any) {
			if event["type"] != "log:notification" {
				continue
			}
			inner := event["payload"].(map[string]any)["event"].(map[string]any)
			if inner["type"] == "artifact:created" || inner["type"] == "workspace:changed" {
				events = append(events, event)
			}
		}
		if len(events) > 0 {
			notifications = append(notifications, map[string]any{"kind": record["kind"], "log_seq": record["log_seq"], "events": events})
		}
	}
	return notifications
}

// Exercises the actual dispatcher, run engine, durable log and reconnect reader.
// Its stable notification envelopes are also consumed by the SDK regression.
func TestWriteArtifactsSurviveEngineHistoryAndSDKFixture(t *testing.T) {
	ctx := context.Background()
	redisServer := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	queue := runner.Redis{Client: client}
	if err := queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", ".blade", "history"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		t.Fatal(err)
	}
	spec := serverapi.RunSpec{SessionID: "s1", UserID: "alice", CWD: "/workspace/project", WorkspaceRoot: "/workspace/project", Mode: "executing", Provider: serverapi.Provider{Model: "test"}, MaxTurns: 2, ToolNames: map[string]string{"Write": "builtin:Write", "Edit": "builtin:Edit"}, Raw: json.RawMessage(`{"session_id":"s1","user_id":"alice"}`)}
	env := &planWriteEnv{}
	engine := loop.Engine{Redis: queue, Server: artifactEngineServer{spec: spec}, Model: &artifactEngineModel{t: t}, Workspace: workspace, RunnerID: "runner-1", UserLimit: 2,
		NewTools: func(ctx context.Context, current serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (loop.Tool, error) {
			return &Dispatcher{execution: env, spec: current, cwdState: loop.CWDStateFromContext(ctx), sharedPlanMu: loop.PlanMutexFromContext(ctx)}, nil
		},
	}
	if _, err := queue.SubmitRun(ctx, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "artifact-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"write report"`)}}); err != nil {
		t.Fatal(err)
	}
	claims, err := queue.ClaimNew(ctx, "runner-1", 1)
	if err != nil || len(claims) != 1 {
		t.Fatalf("claims=%v err=%v", claims, err)
	}
	if err := engine.Run(ctx, claims[0]); err != nil {
		t.Fatal(err)
	}
	if env.writes != 2 || string(env.content) != "item,total\nsales,43\n" {
		t.Fatalf("file writes=%d content=%q", env.writes, env.content)
	}
	reader := server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
	records, err := reader.Read(ctx, 0)
	if err != nil {
		t.Fatal(err)
	}
	notifications := artifactRecordNotifications(records)
	if len(notifications) != 2 {
		t.Fatalf("failed Write must not publish file effects: %v", notifications)
	}
	writeEvents := notifications[0]["events"].([]map[string]any)
	editEvents := notifications[1]["events"].([]map[string]any)
	if len(writeEvents) != 2 || len(editEvents) != 1 {
		t.Fatalf("Write/Edit artifact counts=%v/%v", writeEvents, editEvents)
	}
	expected := map[string]any{"file_path": "reports/report.csv", "content_type": "text/csv", "title": "report.csv", "content": "item,total\nsales,42\n", "loop_name": "root", "durable": true}
	actual := writeEvents[1]["payload"].(map[string]any)["event"].(map[string]any)
	if actual["type"] != "artifact:created" || !reflect.DeepEqual(actual["payload"], expected) {
		t.Fatalf("artifact=%v", actual)
	}
	reloaded := server.RunnerLogReader{Workspace: workspace, SessionID: "s1"}
	replay, err := reloaded.Read(ctx, 0)
	if err != nil || !reflect.DeepEqual(artifactRecordNotifications(replay), notifications) {
		t.Fatalf("reload mismatch: %v %v", replay, err)
	}
	last := records[len(records)-1]["log_seq"].(uint64)
	if duplicate, err := reader.Read(ctx, last); err != nil || len(duplicate) != 0 {
		t.Fatalf("duplicate delivery=%v err=%v", duplicate, err)
	}
	fixtureRecords := make([]map[string]any, 0, len(records))
	for _, record := range records {
		fixtureRecords = append(fixtureRecords, map[string]any{"kind": record["kind"], "log_seq": record["log_seq"], "events": record["events"]})
	}
	fixture, _ := json.MarshalIndent(map[string]any{"records": fixtureRecords, "expected_artifact": expected}, "", "  ")
	fixture = append(fixture, '\n')
	fixturePath := "../testdata/artifact_events.json"
	if os.Getenv("BLADE_UPDATE_ARTIFACT_FIXTURE") == "1" {
		if err := os.WriteFile(fixturePath, fixture, 0600); err != nil {
			t.Fatal(err)
		}
	}
	frozen, err := os.ReadFile(fixturePath)
	if err != nil {
		t.Fatal(err)
	}
	var saved struct {
		Records []struct {
			Kind   string           `json:"kind"`
			LogSeq uint64           `json:"log_seq"`
			Events []map[string]any `json:"events"`
		} `json:"records"`
		ExpectedArtifact map[string]any `json:"expected_artifact"`
	}
	if err := json.Unmarshal(frozen, &saved); err != nil {
		t.Fatal(err)
	}
	var savedRecords []map[string]any
	for _, record := range saved.Records {
		savedRecords = append(savedRecords, map[string]any{"kind": record.Kind, "log_seq": record.LogSeq, "events": record.Events})
	}
	if !reflect.DeepEqual(artifactRecordNotifications(savedRecords), notifications) || !reflect.DeepEqual(saved.ExpectedArtifact, expected) {
		t.Fatal("SDK fixture notifications no longer match real Engine events")
	}
}
