package loop

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestUpgradedRolePreservesMessagePrefixAtProviderBoundary(t *testing.T) {
	for _, removed := range []bool{false, true} {
		for _, compacted := range []bool{false, true} {
			name := "retained-history"
			if compacted {
				name = "compacted-history"
			}
			if removed {
				name += "-cleared-role"
			}
			t.Run(name, func(t *testing.T) {
				atom := serverapi.Atom{Name: "agent-instructions-solution", Order: 350, Status: "present", Value: &serverapi.ContextValue{
					Content: "OLD_ROLE_RULE", Source: map[string]any{"kind": "agent-instructions", "form": "instructions", "key": "solution"},
				}}
				old, err := contextprojection.Project([]serverapi.Atom{atom}, sessions.History{})
				if err != nil || len(old) != 1 {
					t.Fatalf("old projection: %v %v", old, err)
				}
				entries := append(old, sessions.Entry{Kind: "message", ID: "user", ParentID: old[0].ID, Message: json.RawMessage(`{"role":"user","content":"old work"}`)})
				if compacted {
					entries = append(entries, sessions.Entry{Kind: "compaction", ID: "summary", ParentID: "user", Message: json.RawMessage(`{"role":"user","content":"<compaction-summary>preserved business facts</compaction-summary>"}`),
						Extra: map[string]json.RawMessage{"data": json.RawMessage(`{"summary_range":{"start_entry_id":"user","end_entry_id":"user"}}`)}})
				}
				parent := entries[len(entries)-1].ID
				entries = append(entries, sessions.Entry{Kind: "message", ID: "completed-answer", ParentID: parent, Message: json.RawMessage(`{"role":"assistant","content":"completed old work"}`)})
				before := parityHTTP(t, name+"-before", modelHistory(sessions.HistoryFromEntries(entries).ActiveBranchEntries()), "text")
				atom.Value.Content = "NEW_ROLE_RULE"
				if removed {
					atom.Status = "absent"
					atom.Value = nil
				}
				history := sessions.HistoryFromEntries(entries)
				next, err := contextprojection.Project([]serverapi.Atom{atom}, history)
				if err != nil || len(next) != 1 {
					t.Fatalf("new projection: %v %v", next, err)
				}
				next[0].ParentID = history.ActiveBranch
				entries = append(entries, next...)
				wire := parityHTTP(t, name, modelHistory(sessions.HistoryFromEntries(entries).ActiveBranchEntries()), "text")
				encoded, _ := json.Marshal(wire)
				if len(wire) <= len(before) || !reflect.DeepEqual(before, wire[:len(before)]) {
					t.Fatalf("configuration update changed the provider message prefix: before=%v after=%v", before, wire)
				}
				if !strings.Contains(string(encoded), "OLD_ROLE_RULE") || (!removed && !strings.Contains(string(encoded), "NEW_ROLE_RULE")) || (removed && !strings.Contains(string(encoded), "has been removed")) {
					t.Fatalf("missing appended role configuration at provider: %s", encoded)
				}
				if !removed && !strings.Contains(string(encoded), "supersedes earlier snapshots") {
					t.Fatalf("new rules do not supersede earlier rules: %s", encoded)
				}
				if compacted && !strings.Contains(string(encoded), "preserved business facts") {
					t.Fatalf("summary lost: %s", encoded)
				}
				if !strings.Contains(string(old[0].Message), "OLD_ROLE_RULE") {
					t.Fatal("durable old rules were rewritten")
				}
			})
		}
	}
}

type configurationRaceServer struct {
	childServer
	workspace string
	t         *testing.T
	upgraded  bool
	rollback  bool
}

func (s *configurationRaceServer) ResolveToolEnv(context.Context, serverapi.Lookup) (map[string]string, error) {
	return map[string]string{"RELEASE": s.spec.Model}, nil
}

func (s *configurationRaceServer) LoadContextAtoms(context.Context, serverapi.Lookup) ([]serverapi.Atom, error) {
	return []serverapi.Atom{{Name: "role", Order: 350, Status: "present", Value: &serverapi.ContextValue{
		Content: "ROLE_" + s.spec.Model, Source: map[string]any{"kind": "agent-instructions", "key": "solution", "form": "instructions"},
	}}}, nil
}

func (s *configurationRaceServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	prepared, err := fixturePreparedRun(ctx, s, lookup)
	if err != nil || lookup.Section != "" || s.upgraded {
		return prepared, err
	}
	// The upgrade wins the same writer after this delivery has frozen revision 0.
	guard, err := sessions.TryHistoryGuard(s.workspace, lookup.SessionID)
	if err != nil {
		s.t.Fatal(err)
	}
	defer guard.Close()
	s.upgraded = true
	revision := 1
	if s.rollback {
		revision = 0
		prepared.Spec.Model, prepared.Spec.Provider.Model = "transient", "transient"
		prepared.Env["RELEASE"] = "transient"
		prepared.Atoms[0].Value.Content = "ROLE_transient"
	} else {
		s.spec.Model = "new"
		s.spec.Provider.Model = "new"
		s.spec.Raw, _ = json.Marshal(s.spec)
	}
	root := filepath.Join(s.workspace, ".resource-meta", lookup.SessionID)
	if err := os.MkdirAll(root, 0700); err != nil {
		s.t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "session-configuration.json"), []byte(fmt.Sprintf(`{"revision":%d,"publication_generation":1}`, revision)), 0600); err != nil {
		s.t.Fatal(err)
	}
	return prepared, nil
}

func testConfigurationUpgradeBeforeClaim(t *testing.T, rollback bool) {
	engine, queue, workspace, _ := childRunFixture(t, false)
	remote := &configurationRaceServer{childServer: engine.Server.(childServer), workspace: workspace, t: t, rollback: rollback}
	remote.spec.Model, remote.spec.Provider.Model = "old", "old"
	remote.spec.Raw, _ = json.Marshal(remote.spec)
	model := &fakeModel{}
	engine.Server, engine.Model = remote, model
	target := "new"
	if rollback {
		target = "old"
	}
	opened := 0
	engine.NewTools = func(_ context.Context, spec serverapi.RunSpec, _ serverapi.Credential, env map[string]string) (Tool, error) {
		opened++
		if spec.Model != target || spec.Provider.Model != target || env["RELEASE"] != target {
			t.Fatalf("opened stale configuration: spec=%+v env=%v", spec, env)
		}
		return &fakeTool{}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "configuration-race", Kind: "start"})
	err := engine.Run(context.Background(), claim)
	var pending *PreclaimError
	if !errors.As(err, &pending) {
		t.Fatalf("stale preparation was admitted: %v", err)
	}
	if opened != 0 || model.calls != 0 {
		t.Fatalf("stale preparation executed: tools=%d model=%d", opened, model.calls)
	}
	assertBindingPreparationPending(t, queue, workspace)
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if opened != 1 {
		t.Fatalf("retry did not prepare current tools: %d", opened)
	}
	messages, _ := json.Marshal(model.firstMessages)
	if !strings.Contains(string(messages), "ROLE_"+target) || strings.Contains(string(messages), "ROLE_transient") {
		t.Fatalf("stale role context: %s", messages)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	starts := 0
	for _, entry := range history.Entries {
		if entry.Kind == "run_start" {
			starts++
			var frozen serverapi.RunSpec
			if err := json.Unmarshal(entry.Extra["run_spec"], &frozen); err != nil || frozen.Model != target {
				t.Fatalf("stale durable spec: %+v %v", frozen, err)
			}
		}
	}
	if starts != 1 {
		t.Fatalf("retry produced %d starts", starts)
	}
}

func TestConfigurationUpgradeBeforeClaimRequiresFreshPreparation(t *testing.T) {
	t.Run("commit", func(t *testing.T) { testConfigurationUpgradeBeforeClaim(t, false) })
	t.Run("rollback", func(t *testing.T) { testConfigurationUpgradeBeforeClaim(t, true) })
}
