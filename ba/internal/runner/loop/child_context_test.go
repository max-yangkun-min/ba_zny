package loop

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestChildUsesSharedContextStatesFixture(t *testing.T) {
	raw, err := os.ReadFile("../testdata/context_states.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Steps []struct {
			Name     string           `json:"name"`
			Compact  bool             `json:"compact"`
			Atoms    []serverapi.Atom `json:"atoms"`
			Expected []map[string]any `json:"expected_records"`
			Messages []map[string]any `json:"expected_messages"`
		} `json:"steps"`
	}
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatal(err)
	}
	loopName := "agent:fixture"
	entries := []sessions.Entry{{ID: "parent", Kind: "context", LoopName: "root", Message: json.RawMessage(`{"role":"user","content":"parent-only"}`)}}
	tip := "parent"
	for _, step := range fixture.Steps {
		if step.Compact {
			entries = append(entries, sessions.Entry{ID: "summary", Kind: "compaction", LoopName: loopName, ParentID: tip, Message: json.RawMessage(`{"role":"assistant","content":"synthetic summary"}`)})
			tip = "summary"
		}
		records, err := projectChildContext(step.Atoms, loopName, tip, entries)
		if err != nil {
			t.Fatal(err)
		}
		if len(records) != len(step.Expected) {
			t.Fatalf("%s: got %d records, want %d", step.Name, len(records), len(step.Expected))
		}
		for i, record := range records {
			if record.LoopName != loopName {
				t.Fatalf("%s: wrong loop: %s", step.Name, record.LoopName)
			}
			var data, message map[string]any
			if err := json.Unmarshal(record.Extra["data"], &data); err != nil {
				t.Fatal(err)
			}
			got := map[string]any{}
			for key := range step.Expected[i] {
				got[key] = data[key]
			}
			if !reflect.DeepEqual(got, step.Expected[i]) {
				t.Fatalf("%s: got %v, want %v", step.Name, got, step.Expected[i])
			}
			if err := json.Unmarshal(record.Message, &message); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(message, step.Messages[i]) {
				t.Fatalf("%s: message=%v want=%v", step.Name, message, step.Messages[i])
			}
			record.ID, record.ParentID = fmt.Sprintf("child-%d", len(entries)), tip
			entries = append(entries, record)
			tip = record.ID
		}
	}
}

func TestChildFrozenEmptyAndAtomSnapshotRoundTrip(t *testing.T) {
	for _, atoms := range [][]serverapi.Atom{{}, {{Name: "failed", Status: "unavailable", ErrorCode: "timeout"}, {Name: "gone", Status: "absent"}}} {
		encoded, err := json.Marshal(childSpec{ContextAtoms: atoms})
		if err != nil {
			t.Fatal(err)
		}
		var restored childSpec
		if err := json.Unmarshal(encoded, &restored); err != nil {
			t.Fatal(err)
		}
		if restored.ContextAtoms == nil || !reflect.DeepEqual(atoms, restored.ContextAtoms) {
			t.Fatalf("frozen snapshot changed: %s", encoded)
		}
		records, err := projectChildContext(restored.ContextAtoms, "agent:empty", "parent", nil)
		if err != nil || len(records) != 0 {
			t.Fatalf("empty/failed snapshot unexpectedly published: %v, %v", records, err)
		}
	}
}

func TestChildContextNeverUsesParentBaseline(t *testing.T) {
	atoms := []serverapi.Atom{{Name: "shared", Status: "present", Value: &serverapi.ContextValue{Source: map[string]any{"kind": "test", "key": "shared"}, Content: "frozen-child"}}}
	first, err := projectChildContext(atoms, "root", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	first[0].ID = "parent"
	records, err := projectChildContext(atoms, "agent:isolated", "parent", first)
	if err != nil || len(records) != 1 {
		t.Fatalf("parent consumed child baseline: %v, %v", records, err)
	}
}

type pausedContextServer struct {
	childServer
	empty      bool
	frozen     bool
	childModel *childModel
}

func (s *pausedContextServer) GetChildSpec(ctx context.Context, lookup serverapi.Lookup, loopName, prompt, skill string) (serverapi.ChildSpec, error) {
	if s.frozen {
		return serverapi.ChildSpec{}, fmt.Errorf("child sources must not reload on resume")
	}
	spec, err := s.childServer.GetChildSpec(ctx, lookup, loopName, prompt, skill)
	if s.empty {
		spec.ContextAtoms = []serverapi.Atom{}
	}
	return spec, err
}

func (s *pausedContextServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	return fixturePreparedRun(ctx, s, lookup)
}

func (s *pausedContextServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	content := "parent workspace before child"
	if s.childModel.childCalls >= 2 {
		content = "parent workspace after child"
	}
	return []serverapi.Atom{{Name: "workspace", Status: "present", Value: &serverapi.ContextValue{
		Content: content, Source: map[string]any{"kind": "test", "key": "workspace", "form": "snapshot", "version": s.childModel.childCalls},
	}}}, nil
}

func (s *pausedContextServer) RenderSystemSections(context.Context, serverapi.Lookup, serverapi.RunSpec) (string, error) {
	if s.childModel.childCalls >= 2 {
		return "parent prompt after child", nil
	}
	return "parent prompt before child", nil
}

type pausedContextModel struct {
	*childModel
	resumedChildRequest []any
	parentRequest       []any
}

func (m *pausedContextModel) Complete(ctx context.Context, request llm.Request, delta func(llm.DeltaEvent)) (llm.Message, error) {
	if m.childCalls > 0 && request.Messages[0].(map[string]any)["content"] == "child prompt" {
		m.resumedChildRequest = request.Messages
	}
	if m.childCalls >= 2 && request.Messages[0].(map[string]any)["content"] != "child prompt" {
		m.parentRequest = request.Messages
	}
	return m.childModel.Complete(ctx, request, delta)
}

func TestPausedChildLegacySpecAndFrozenEmptyResumeWithoutSources(t *testing.T) {
	for _, empty := range []bool{false, true} {
		t.Run(fmt.Sprintf("empty=%t", empty), func(t *testing.T) {
			engine, queue, workspace, originalModel := childRunFixture(t, true)
			remote := &pausedContextServer{childServer: engine.Server.(childServer), empty: empty, childModel: originalModel}
			model := &pausedContextModel{childModel: originalModel}
			engine.Server, engine.Model = remote, model
			first := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "before-upgrade", Kind: "start"})
			if err := engine.Run(context.Background(), first); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
			entries, err := sessions.Read(path)
			if err != nil {
				t.Fatal(err)
			}
			var loopName, contextID string
			for _, entry := range entries {
				if entry.Kind == "loop_started" {
					loopName = entry.LoopName
				}
				if entry.Kind == "context" && entry.LoopName != "root" {
					contextID = entry.ID
				}
			}
			if loopName == "" || (contextID == "") != empty {
				t.Fatalf("missing fixture loop/context: %s %s", loopName, contextID)
			}
			var log bytes.Buffer
			for _, entry := range entries {
				if entry.Kind == "loop_started" {
					var spec map[string]json.RawMessage
					if err := json.Unmarshal(entry.Extra["loop_spec"], &spec); err != nil {
						t.Fatal(err)
					}
					if empty {
						if string(spec["context_atoms"]) != "[]" {
							t.Fatalf("empty snapshot=%s", spec["context_atoms"])
						}
					} else {
						// Reproduce the old persisted spec: redundant pre-projected payloads,
						// no atom snapshot. Durable child Context remains the only model source.
						delete(spec, "context_atoms")
						spec["context_messages"] = json.RawMessage(`[{"role":"user","content":"obsolete spec payload"}]`)
						for _, contextEntry := range entries {
							if contextEntry.ID == contextID {
								spec["context_records"], err = json.Marshal([]sessions.Entry{contextEntry})
								if err != nil {
									t.Fatal(err)
								}
							}
						}
						entry.Extra["loop_spec"], err = json.Marshal(spec)
						if err != nil {
							t.Fatal(err)
						}
					}
				}
				encoded, err := json.Marshal(entry)
				if err != nil {
					t.Fatal(err)
				}
				log.Write(encoded)
				log.WriteByte('\n')
			}
			if err := os.WriteFile(path, log.Bytes(), 0600); err != nil {
				t.Fatal(err)
			}
			persistChildAnswer(t, workspace, "question-1", "saved answer")
			remote.frozen = true
			restarted := &Engine{
				Redis: queue, Server: remote, Model: model, NewTools: engine.NewTools,
				Workspace: workspace, RunnerID: "runner-after-upgrade", UserLimit: engine.UserLimit,
			}
			second := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "after-upgrade", Kind: "start"})
			if err := restarted.Run(context.Background(), second); err != nil {
				t.Fatal(err)
			}
			request, err := json.Marshal(model.resumedChildRequest)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(request), "saved answer") || strings.Contains(string(request), "obsolete spec payload") || strings.Contains(string(request), "child context") == empty {
				t.Fatalf("restored child model input=%s", request)
			}
			parent, err := json.Marshal(model.parentRequest)
			if err != nil || !strings.Contains(string(parent), "parent workspace after child") || !strings.Contains(string(parent), "parent prompt after child") {
				t.Fatalf("parent kept its pre-child snapshot: %s, %v", parent, err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			if len(sessions.PendingQuestions(history)) != 0 {
				t.Fatal("child remained paused")
			}
			contextCount := 0
			var resumedAnswer sessions.Entry
			for _, entry := range history.Entries {
				if entry.Kind == "context" && entry.LoopName == loopName {
					contextCount++
					if entry.ID != contextID {
						t.Fatal("resume replaced existing child Context")
					}
				}
				if entry.Kind == "message" && entry.LoopName == loopName && strings.Contains(string(entry.Message), `"tool_call_id":"question-1"`) && strings.Contains(string(entry.Message), `"role":"tool"`) {
					resumedAnswer = entry
				}
			}
			wantContexts := 1
			if empty {
				wantContexts = 0
			}
			if contextCount != wantContexts || resumedAnswer.ID == "" {
				t.Fatalf("contexts=%d resumed answer=%+v", contextCount, resumedAnswer)
			}
			branch := (sessions.History{Entries: history.Entries, ActiveBranch: resumedAnswer.ID}).ActiveBranchEntries()
			hasContext, hasAnswer := false, false
			for _, entry := range branch {
				hasContext = hasContext || entry.ID == contextID
				hasAnswer = hasAnswer || entry.Kind == "ask_user_answer" && entry.ID == resumedAnswer.ParentID
			}
			if (!empty && !hasContext) || !hasAnswer {
				t.Fatalf("resumed branch lost context/answer: context=%t answer=%t", hasContext, hasAnswer)
			}
		})
	}
}
