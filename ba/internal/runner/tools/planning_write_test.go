package tools

import (
	"context"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type planWriteEnv struct {
	fakeEnvironment
	content []byte
	writes  int
}

func (e *planWriteEnv) ReadFile(_ context.Context, _ string, _ int) ([]byte, error) {
	return e.content, nil
}
func (e *planWriteEnv) WriteFile(_ context.Context, _ string, content []byte, _ ...string) error {
	e.writes++
	e.content = content
	return nil
}

func TestPlanningToolsAreReadOnly(t *testing.T) {
	ctx := context.Background()
	env := &planWriteEnv{content: []byte("user-owned content")}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{Mode: "planning", CWD: "/workspace"}}
	for _, name := range []string{"file_ops:Write", "file_ops:Edit", "builtin:Bash", "builtin:BgBash", "fork:Agent", "workflow:run", "code:run", "builtin:plan_mark", "lazy:search", "lazy:run", "mcp_project:Read", "builtin:ExitPlanMode", "builtin:update_plan"} {
		result := d.Call(ctx, "root", name, "call", map[string]any{"path": "PLAN.yaml", "content": "changed"})
		if !result.IsError || env.writes != 0 || string(env.content) != "user-owned content" {
			t.Fatalf("%s: %+v, writes=%d", name, result, env.writes)
		}
	}
	if _, _, err := d.ExecuteHook(ctx, "touch file", "{}", 0); err == nil {
		t.Fatal("planning allowed a shell hook")
	}
	if result := d.Call(ctx, "root", "file_ops:Read", "read", map[string]any{"path": "notes.txt"}); result.IsError {
		t.Fatalf("read-only file tool rejected: %+v", result)
	}
}
