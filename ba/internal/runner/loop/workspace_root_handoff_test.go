package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type workspaceRootHandoffServer struct {
	childServer
	state          *CWDState
	commits        int
	pathsAtCommit  [2]string
	committedEntry string
}

func (s *workspaceRootHandoffServer) CommitWorkspaceChange(_ context.Context, _ serverapi.Lookup, recordID string) error {
	s.commits++
	s.pathsAtCommit[0], s.pathsAtCommit[1] = s.state.Paths()
	s.committedEntry = recordID
	return nil
}

type workspaceRootHandoffModel struct {
	name, destination string
	calls             int
}

func (m *workspaceRootHandoffModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	m.calls++
	if m.calls == 1 {
		args, _ := json.Marshal(map[string]string{"path": m.destination})
		return llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{orderedToolCall("move", m.name, string(args))}}, nil
	}
	return llm.Message{Role: "assistant", Content: "done"}, nil
}

type workspaceRootHandoffTool struct {
	engine      *Engine
	server      *workspaceRootHandoffServer
	state       *CWDState
	destination string
	permanent   bool
	calls       int
}

func (*workspaceRootHandoffTool) Close() error { return nil }

func (tool *workspaceRootHandoffTool) Call(context.Context, string, string, string, map[string]any) ToolResult {
	tool.calls++
	if !tool.permanent {
		tool.state.Set(tool.destination)
		tool.engine.BeginDrain()
		return ToolResult{Output: "temporary cwd changed"}
	}
	data, _ := json.Marshal(map[string]string{"from": tool.state.Get(), "to": tool.destination})
	return ToolResult{Output: "workspace changed", Metadata: map[string]any{"workspace_change": map[string]any{"to": tool.destination}},
		AppendRecords: []sessions.Entry{{Kind: "workspace_change", Extra: map[string]json.RawMessage{"data": data}}}}
}

func (tool *workspaceRootHandoffTool) ApplyCommitted(ToolResult) {
	if tool.server.commits != 1 {
		panic("workspace applied before authority accepted the change")
	}
	tool.state.CommitWorkspace(tool.destination)
	tool.engine.BeginDrain()
}

func TestWorkspaceRootHandoffRestoresCommittedBoundary(t *testing.T) {
	const initialCWD = "/initial/project/subdir"
	for _, test := range []struct {
		name        string
		frozenRoot  string
		destination string
		permanent   bool
		legacy      bool
		wantRoot    string
	}{
		{name: "accepted-cd", frozenRoot: "/initial/project", destination: "/accepted/project", permanent: true, wantRoot: "/accepted/project"},
		{name: "temporary-cwd", frozenRoot: "/initial/project", destination: "/outside/temporary", wantRoot: "/initial/project"},
		{name: "legacy-boundary", frozenRoot: "/initial/project", destination: "/outside/temporary", legacy: true, wantRoot: "/initial/project"},
		{name: "legacy-boundary-and-spec", destination: "/outside/temporary", legacy: true, wantRoot: initialCWD},
	} {
		t.Run(test.name, func(t *testing.T) {
			engine, queue, workspace, _ := childRunFixture(t, false)
			engine.ServiceKey = bytes.Repeat([]byte{4}, 32)
			server := &workspaceRootHandoffServer{childServer: engine.Server.(childServer)}
			server.spec.CWD, server.spec.WorkspaceRoot = initialCWD, test.frozenRoot
			server.spec.ToolNames = map[string]string{"CD": "workspace:CD", "Bash": "builtin:Bash"}
			var err error
			server.spec.Raw, err = json.Marshal(server.spec)
			if err != nil {
				t.Fatal(err)
			}
			engine.Server = server
			model := &workspaceRootHandoffModel{name: "Bash", destination: test.destination}
			if test.permanent {
				model.name = "CD"
			}
			engine.Model = model
			tool := &workspaceRootHandoffTool{engine: engine, server: server, destination: test.destination, permanent: test.permanent}
			engine.NewTools = func(ctx context.Context, _ serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
				tool.state = CWDStateFromContext(ctx)
				server.state = tool.state
				return tool, nil
			}
			ctx := context.Background()
			claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "r1", Kind: "start"})
			if err := engine.Run(ctx, claim); err != nil {
				t.Fatal(err)
			}
			if model.calls != 1 || tool.calls != 1 {
				t.Fatalf("old runner did not hand off after the tool: model=%d tool=%d", model.calls, tool.calls)
			}
			if test.permanent {
				if server.commits != 1 || server.committedEntry == "" || server.pathsAtCommit != [2]string{initialCWD, test.frozenRoot} {
					t.Fatalf("CD was not accepted before changing paths: commits=%d entry=%q paths=%v", server.commits, server.committedEntry, server.pathsAtCommit)
				}
			} else if server.commits != 0 {
				t.Fatal("temporary cwd became an authoritative workspace change")
			}
			resumes, err := queue.ClaimNew(ctx, "runner-2", 1)
			if err != nil || len(resumes) != 1 {
				t.Fatalf("resume: %+v %v", resumes, err)
			}
			resume := resumes[0]
			if resume.Request.Kind != "resume" || resume.Request.RunID != "r1" || resume.Request.HandoffLogSeq == 0 {
				t.Fatalf("invalid handoff: %+v", resume)
			}
			frozen, boundary, err := runner.ReadResume(workspace, resume)
			if err != nil || boundary == nil {
				t.Fatalf("missing persisted boundary: %+v %v", boundary, err)
			}
			if boundary.CWD != test.destination || boundary.WorkspaceRoot != test.wantRoot {
				t.Fatalf("persisted paths: cwd=%q root=%q", boundary.CWD, boundary.WorkspaceRoot)
			}
			var frozenSpec serverapi.RunSpec
			if err := json.Unmarshal(frozen, &frozenSpec); err != nil {
				t.Fatal(err)
			}
			if frozenSpec.CWD != initialCWD || frozenSpec.WorkspaceRoot != test.frozenRoot {
				t.Fatalf("handoff rewrote the frozen spec: cwd=%q root=%q", frozenSpec.CWD, frozenSpec.WorkspaceRoot)
			}
			if test.legacy {
				omitHandoffWorkspaceRoot(t, workspace, resume.Request.HandoffLogSeq)
				_, legacyBoundary, err := runner.ReadResume(workspace, resume)
				if err != nil || legacyBoundary == nil || legacyBoundary.WorkspaceRoot != "" || legacyBoundary.CWD != test.destination {
					t.Fatalf("invalid old boundary: %+v %v", legacyBoundary, err)
				}
			}
			// Fresh session configuration must not replace either the committed
			// boundary or the original root when resuming an older boundary.
			server.spec.CWD, server.spec.WorkspaceRoot = "/unrelated/current", "/unrelated/current"
			opened := 0
			next := &Engine{Redis: queue, Server: server, Model: model, Workspace: workspace, RunnerID: "runner-2", UserLimit: 2,
				ServiceKey: engine.ServiceKey, NewTools: func(ctx context.Context, spec serverapi.RunSpec, _ serverapi.Credential, _ map[string]string) (Tool, error) {
					opened++
					if spec.CWD != test.destination || spec.WorkspaceRoot != test.wantRoot {
						t.Errorf("restored spec: cwd=%q root=%q; want %q/%q", spec.CWD, spec.WorkspaceRoot, test.destination, test.wantRoot)
					}
					state := CWDStateFromContext(ctx)
					if state == nil || state == tool.state {
						t.Fatal("new engine did not create its own run path state")
					}
					if cwd, root := state.Paths(); cwd != test.destination || root != test.wantRoot {
						t.Errorf("restored tool paths: cwd=%q root=%q; want %q/%q", cwd, root, test.destination, test.wantRoot)
					}
					return &fakeTool{}, nil
				}}
			if err := next.Run(ctx, resume); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			starts, ends := 0, 0
			var steps []int
			for _, entry := range history.Entries {
				switch entry.Kind {
				case "run_start":
					starts++
				case "run_end":
					ends++
					var runID, status, cwd string
					_ = json.Unmarshal(entry.Extra["run_id"], &runID)
					_ = json.Unmarshal(entry.Extra["status"], &status)
					_ = json.Unmarshal(entry.Extra["workspace_cwd"], &cwd)
					if runID != "r1" || status != "completed" || cwd != test.destination {
						t.Fatalf("resumed run did not finish at its handoff cwd: run=%q status=%q cwd=%q", runID, status, cwd)
					}
				case "step_start":
					var index int
					if err := json.Unmarshal(entry.Extra["step_index"], &index); err != nil {
						t.Fatal(err)
					}
					steps = append(steps, index)
				}
			}
			if starts != 1 || ends != 1 || !reflect.DeepEqual(steps, []int{0, 1}) || opened != 1 || model.calls != 2 || tool.calls != 1 {
				t.Fatalf("lost same-run continuity: starts=%d ends=%d steps=%v opened=%d models=%d tools=%d", starts, ends, steps, opened, model.calls, tool.calls)
			}
		})
	}
}

func omitHandoffWorkspaceRoot(t *testing.T, workspace string, logSeq uint64) {
	t.Helper()
	path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
	entries, err := sessions.Read(path)
	if err != nil {
		t.Fatal(err)
	}
	var out bytes.Buffer
	found := false
	for _, entry := range entries {
		if entry.Kind == "step_end" && entry.LogSeq == logSeq {
			// Emulate an older writer's shape on a real Engine handoff. Keep
			// the frozen spec, Redis delivery, log sequence and cwd untouched.
			delete(entry.Extra, "workspace_root")
			found = true
		}
		if err := json.NewEncoder(&out).Encode(entry); err != nil {
			t.Fatal(err)
		}
	}
	if !found {
		t.Fatal("handoff boundary not found")
	}
	if err := os.WriteFile(path, out.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
}
