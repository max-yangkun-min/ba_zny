package tools

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type planningWriteEnvironment struct {
	planWriteEnv
	confined, ordinary int
	root, path         string
	err                error
}

func (e *planningWriteEnvironment) WriteFile(ctx context.Context, path string, content []byte, tags ...string) error {
	e.ordinary++
	return e.planWriteEnv.WriteFile(ctx, path, content, tags...)
}

func (e *planningWriteEnvironment) WriteWorkspaceFile(ctx context.Context, path, root string, content []byte, tags ...string) error {
	e.confined++
	e.root, e.path = root, path
	if e.err != nil {
		return e.err
	}
	return e.planWriteEnv.WriteFile(ctx, path, content, tags...)
}

func TestPlanningFileMutationsUseConfinedExecution(t *testing.T) {
	const original = "title: P\nobjective: O\nsteps:\n- label: Before\n"
	for _, tool := range []string{"Write", "Edit"} {
		for _, tc := range []struct {
			name, mode, namespace, root string
			rejected                    bool
		}{
			{"sandbox", "planning", "sandbox", "/workspace/project", false},
			{"native", "planning", "native", `C:\Users\alice\project`, false},
			{"sandbox absolute", "planning", "sandbox", "/workspace/project", false},
			{"native absolute", "planning", "native", `C:\Users\alice\project`, false},
			{"sandbox rejected link", "planning", "sandbox", "/workspace/project", true},
			{"native rejected link", "planning", "native", `C:\Users\alice\project`, true},
			{"ordinary agent write", "executing", "sandbox", "/workspace/project", false},
		} {
			t.Run(tool+"/"+tc.name, func(t *testing.T) {
				env := &planningWriteEnvironment{planWriteEnv: planWriteEnv{content: []byte(original)}}
				if tc.rejected {
					env.err = errors.New("refusing to write through symlink path")
				}
				d := &Dispatcher{execution: env, spec: serverapi.RunSpec{Mode: tc.mode, PathNamespace: tc.namespace, CWD: tc.root, WorkspaceRoot: tc.root}}
				args := map[string]any{"path": "PLAN.yaml", "content": strings.ReplaceAll(original, "Before", "After"), "edits": []any{map[string]any{"old_text": "Before", "new_text": "After"}}}
				if strings.Contains(tc.name, "absolute") {
					args["path"] = d.planPath()
				}
				result := d.Call(context.Background(), "root", "builtin:"+tool, "plan-write", args)
				if tc.mode == "planning" {
					if env.confined != 1 || env.ordinary != 0 || env.root != tc.root || env.path != d.planPath() {
						t.Fatalf("unconfined planning mutation: confined=%d ordinary=%d path=%q root=%q", env.confined, env.ordinary, env.path, env.root)
					}
				} else if env.confined != 0 || env.ordinary != 1 {
					t.Fatalf("executing-mode contract changed: confined=%d ordinary=%d", env.confined, env.ordinary)
				}
				if tc.rejected {
					if !result.IsError || result.Metadata != nil || env.writes != 0 || string(env.content) != original {
						t.Fatalf("rejected mutation had side effects: result=%+v writes=%d content=%q", result, env.writes, env.content)
					}
				} else if result.IsError || env.writes != 1 || !strings.Contains(string(env.content), "After") {
					t.Fatalf("normal mutation failed: result=%+v writes=%d content=%q", result, env.writes, env.content)
				}
			})
		}
	}
}
