package loop

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type fileHookServer struct {
	childServer
	dir      string
	enabled  bool
	prepares int
}

func (s *fileHookServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	s.prepares++
	return fixturePreparedRun(ctx, s, lookup)
}
func (s *fileHookServer) GetHookConfigs(context.Context, serverapi.Lookup) ([]json.RawMessage, error) {
	if !s.enabled {
		return nil, nil
	}
	config, err := json.Marshal(map[string]any{"hooks": map[string]any{"ChatStart": []any{map[string]any{"hooks": []any{map[string]any{"command": "printf after-hook-instructions > AGENTS.md; printf after-hook-skill > .agents/skills/existing/SKILL.md; mkdir -p .agents/skills/new; printf newly-discovered-skill > .agents/skills/new/SKILL.md"}}}}}})
	return []json.RawMessage{config}, err
}
func (s *fileHookServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	instructions, err := os.ReadFile(filepath.Join(s.dir, "AGENTS.md"))
	if err != nil {
		return nil, err
	}
	paths, err := filepath.Glob(filepath.Join(s.dir, ".agents", "skills", "*", "SKILL.md"))
	if err != nil {
		return nil, err
	}
	var skills []string
	for _, path := range paths {
		content, err := os.ReadFile(path)
		if err != nil {
			return nil, err
		}
		skills = append(skills, string(content))
	}
	return []serverapi.Atom{
		{Name: "agent-instructions", Status: "present", Value: &serverapi.ContextValue{Content: string(instructions), Source: map[string]any{"kind": "agent-instructions", "key": "workspace", "form": "diff"}}},
		{Name: "skill-catalog", Status: "present", Value: &serverapi.ContextValue{Content: strings.Join(skills, "\n"), Source: map[string]any{"kind": "skill-catalog", "key": "workspace", "form": "diff"}}},
	}, nil
}

type fileHookTool struct{ dir string }

func (fileHookTool) Close() error { return nil }
func (fileHookTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	panic("unexpected model tool")
}
func (t fileHookTool) ExecuteHook(ctx context.Context, command, payload string, timeout time.Duration) (int, string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "sh", "-c", command)
	cmd.Dir, cmd.Stdin = t.dir, strings.NewReader(payload)
	output, err := cmd.CombinedOutput()
	if cmd.ProcessState == nil {
		return -1, string(output), err
	}
	return cmd.ProcessState.ExitCode(), string(output), err
}

type hookContextModel struct{ messages string }

func (m *hookContextModel) Complete(_ context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	encoded, _ := json.Marshal(req.Messages)
	m.messages = string(encoded)
	return llm.Message{Role: "assistant", Content: "done"}, nil
}
func TestChatStartRefreshesFileContext(t *testing.T) {
	for _, enabled := range []bool{false, true} {
		t.Run(map[bool]string{false: "ordinary-turn", true: "hook-turn"}[enabled], func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			dir := t.TempDir()
			if err := os.MkdirAll(filepath.Join(dir, ".agents", "skills", "existing"), 0700); err != nil {
				t.Fatal(err)
			}
			for name, content := range map[string]string{"AGENTS.md": "before-hook-instructions", ".agents/skills/existing/SKILL.md": "before-hook-skill"} {
				if err := os.WriteFile(filepath.Join(dir, name), []byte(content), 0600); err != nil {
					t.Fatal(err)
				}
			}
			server := &fileHookServer{childServer: engine.Server.(childServer), dir: dir, enabled: enabled}
			server.spec.Message = json.RawMessage(`"start"`)
			engine.Server = server
			engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
				return fileHookTool{dir}, nil
			}
			model := &hookContextModel{}
			engine.Model = model
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
			if err := engine.Run(context.Background(), claim); err != nil {
				t.Fatal(err)
			}
			want, unwanted, prepares := "before-hook", "newly-discovered-skill", 1
			if enabled {
				want, unwanted, prepares = "after-hook", "before-hook", 2
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			encoded, _ := json.Marshal(history.Entries)
			events, err := queue.Client.XRange(context.Background(), "sess:{s1}:evt", "-", "+").Result()
			if err != nil {
				t.Fatal(err)
			}
			live, _ := json.Marshal(events)
			for source, value := range map[string]string{"model": model.messages, "history": string(encoded), "live": string(live)} {
				if !strings.Contains(value, want+"-instructions") || !strings.Contains(value, want+"-skill") || strings.Contains(value, unwanted) || (enabled && !strings.Contains(value, "newly-discovered-skill")) {
					t.Fatalf("%s has stale or missing context: %s", source, value)
				}
			}
			if server.prepares != prepares {
				t.Fatalf("prepares=%d want=%d", server.prepares, prepares)
			}
		})
	}
}
