package tools

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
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

func TestPlanningWriteNormalizesAndEditRejectsInvalidPlan(t *testing.T) {
	env := &planWriteEnv{}
	d := &Dispatcher{execution: env, spec: serverapi.RunSpec{Mode: "planning", CWD: "/workspace", WorkspaceRoot: "/workspace"}}
	result := d.write(context.Background(), "write", map[string]any{"file_path": "PLAN.yaml", "content": "title: 项目\nobjective: 交付\nsteps:\n  - label: 准备\n    children:\n      - label: 检查\n    skill: demo\n"})
	if result.IsError || env.writes != 1 || !strings.Contains(string(env.content), `id: "1.1"`) || result.Metadata["workspace_changed"] != true {
		t.Fatalf("write=%+v content=%s writes=%d", result, env.content, env.writes)
	}
	before := string(env.content)
	result = d.edit(context.Background(), "edit", map[string]any{"file_path": "PLAN.yaml", "edits": []any{
		map[string]any{"old_text": "label: 检查", "new_text": "label: ''"},
	}})
	if !result.IsError || env.writes != 1 || string(env.content) != before {
		t.Fatalf("invalid edit changed plan: result=%+v content=%s", result, env.content)
	}
	result = d.edit(context.Background(), "edit", map[string]any{"file_path": "PLAN.yaml", "edits": []any{
		map[string]any{"old_text": "label: 检查", "new_text": "label: 复核"},
	}})
	if result.IsError || env.writes != 2 || result.Metadata["workspace_changed"] != true {
		t.Fatalf("valid edit=%+v content=%s", result, env.content)
	}
	if allowed := d.write(context.Background(), "write", map[string]any{"file_path": "other.yaml", "content": "anything"}); !allowed.IsError || env.writes != 2 {
		t.Fatalf("planning path guard: %+v", allowed)
	}
}

func TestPlanEditWaitsForReviewWrite(t *testing.T) {
	env := &planWriteEnv{content: []byte("title: P\nobjective: O\nsteps:\n- id: '1'\n  label: Before\n")}
	shared := new(sync.Mutex)
	root := &Dispatcher{sharedPlanMu: shared, execution: env, spec: serverapi.RunSpec{Mode: "executing", CWD: "/workspace", WorkspaceRoot: "/workspace"}}
	child := &Dispatcher{sharedPlanMu: shared, execution: env, spec: root.spec}
	if root.PlanMutex() != child.PlanMutex() {
		t.Fatal("root review and child edit use different locks")
	}
	root.PlanMutex().Lock()
	started := make(chan struct{})
	done := make(chan loop.ToolResult, 1)
	go func() {
		close(started)
		done <- child.edit(context.Background(), "edit", map[string]any{"file_path": "PLAN.yaml", "edits": []any{
			map[string]any{"old_text": "label: Review", "new_text": "label: Foreground"},
		}})
	}()
	<-started
	if err := root.WritePlan(context.Background(), []byte("title: P\nobjective: O\nsteps:\n- id: '1'\n  label: Review\n")); err != nil {
		root.PlanMutex().Unlock()
		t.Fatal(err)
	}
	root.PlanMutex().Unlock()
	result := <-done
	if result.IsError || !strings.Contains(string(env.content), "label: Foreground") || env.writes != 2 {
		t.Fatalf("edit=%+v plan=%s writes=%d", result, env.content, env.writes)
	}
}
