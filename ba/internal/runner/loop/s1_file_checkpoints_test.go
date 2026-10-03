package loop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type fileCheckpointCall struct {
	key   *string
	value string
}
type fileCheckpointServer struct {
	childServer
	workspace string
	value     string
	calls     []fileCheckpointCall
	offline   bool
	t         *testing.T
}

func (s *fileCheckpointServer) SnapshotSkillFiles(ctx context.Context, lookup serverapi.Lookup, key *string) error {
	if ctx.Err() != nil {
		s.t.Fatal("cancelled run skipped final file capture")
	}
	guard, err := sessions.TryHistoryGuard(s.workspace, lookup.SessionID)
	if err == nil {
		guard.Close()
		s.t.Fatal("file checkpoint ran without history ownership")
	}
	if !errors.Is(err, sessions.ErrHistoryBusy) {
		s.t.Fatal(err)
	}
	var copyKey *string
	if key != nil {
		value := *key
		copyKey = &value
	}
	s.calls = append(s.calls, fileCheckpointCall{copyKey, s.value})
	if s.offline {
		return errors.New("server connection refused")
	}
	return nil
}

type fileCheckpointTool struct {
	server *fileCheckpointServer
	pause  bool
}

func (t *fileCheckpointTool) Close() error { return nil }
func (t *fileCheckpointTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	t.server.value = "v2"
	if t.pause {
		return ToolResult{Output: "waiting", Pause: map[string]any{"name": "builtin:AskUserQuestion", "questions": []any{}}}
	}
	return ToolResult{Output: "changed"}
}

type fileCheckpointModel struct {
	fakeModel
	phase string
	queue runner.Redis
}

func (m *fileCheckpointModel) Complete(ctx context.Context, r llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if m.fakeModel.calls == 1 {
		if m.phase == "failure" {
			return llm.Message{}, errors.New("model failed")
		}
		if m.phase == "cancel" {
			_, err := m.queue.SendCommand(context.Background(), "s1", runner.Command{ID: "stop", Kind: "StopRun", Payload: json.RawMessage(`{"run_id":"file-run"}`)})
			if err != nil {
				return llm.Message{}, err
			}
			<-ctx.Done()
			return llm.Message{}, ctx.Err()
		}
	}
	return m.fakeModel.Complete(ctx, r, delta)
}
func TestFileCheckpointsCaptureBeforeInputAndBeforeEveryRunExit(t *testing.T) {
	for _, phase := range []string{"completed", "pause", "failure", "cancel", "offline", "root"} {
		t.Run(phase, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			remote := &fileCheckpointServer{childServer: engine.Server.(childServer), workspace: workspace, value: "v1", offline: phase == "offline", t: t}
			remote.spec.FileCheckpointsEnabled = true
			remote.spec.ToolNames["Bash"] = "Bash"
			if phase == "root" {
				if err := os.WriteFile(filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl"), nil, 0600); err != nil {
					t.Fatal(err)
				}
				remote.spec.BranchTip = ""
			}
			remote.spec.Raw, _ = json.Marshal(remote.spec)
			engine.Server = remote
			engine.Model = &fileCheckpointModel{phase: phase, queue: queue}
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return &fileCheckpointTool{server: remote, pause: phase == "pause"}, nil
			}
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "file-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"new task"`)}})
			started := time.Now()
			err := engine.Run(context.Background(), claim)
			if phase == "failure" {
				if err == nil {
					t.Fatal("model failure missing")
				}
			} else if err != nil {
				t.Fatal(err)
			}
			if time.Since(started) > 3*time.Second {
				t.Fatal("best-effort snapshot delayed an offline server")
			}
			if len(remote.calls) != 2 || remote.calls[0].value != "v1" || remote.calls[1].value != "v2" {
				t.Fatalf("snapshots=%+v", remote.calls)
			}
			if phase == "root" {
				if remote.calls[0].key != nil {
					t.Fatal("initial empty tip was not null root")
				}
			} else if remote.calls[0].key == nil || *remote.calls[0].key != "user-1" {
				t.Fatal("opening snapshot did not use pre-input tip")
			}
			if remote.calls[1].key == nil {
				t.Fatal("final snapshot has no branch tip")
			}
		})
	}
}
