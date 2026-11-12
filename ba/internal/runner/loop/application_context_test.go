package loop

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	contextprojection "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type executionContextServer struct {
	childServer
	read func(context.Context, serverapi.Lookup, string) ([]serverapi.Atom, error)
}

func (s executionContextServer) ApplicationAtoms(ctx context.Context, lookup serverapi.Lookup, run string) ([]serverapi.Atom, error) {
	return s.read(ctx, lookup, run)
}
func (s executionContextServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	result, err := s.childServer.PrepareRun(ctx, lookup)
	if err != nil {
		return result, err
	}
	var input, raw map[string]json.RawMessage
	_ = json.Unmarshal(lookup.Input, &input)
	_ = json.Unmarshal(result.Spec.Raw, &raw)
	for key, value := range input {
		raw[key] = value
	}
	result.Spec.Raw, _ = json.Marshal(raw)
	result.Spec.ContextSources = input["context_sources"]
	_ = json.Unmarshal(input["client_request_id"], &result.Spec.ClientRequestID)
	return result, nil
}

func TestApplicationContextReadsAfterOwnershipAndAtSupplementConsumption(t *testing.T) {
	ctx := context.Background()
	engine, queue, workspace, _ := childRunFixture(t, false)
	path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
	if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\",\"id\":\"s1\",\"log_seq\":1}\n{\"kind\":\"message\",\"id\":\"user-1\",\"log_seq\":2,\"message\":{\"role\":\"user\",\"content\":\"start\"}}\n"), 0600); err != nil {
		t.Fatal(err)
	}
	current := "before queue"
	reads := 0
	engine.Server = executionContextServer{childServer: engine.Server.(childServer), read: func(ctx context.Context, lookup serverapi.Lookup, run string) ([]serverapi.Atom, error) {
		reads++
		guard, err := sessions.TryHistoryGuard(workspace, "s1")
		if !errors.Is(err, sessions.ErrHistoryBusy) {
			if guard != nil {
				guard.Close()
			}
			t.Fatalf("read occurred outside actual ownership: %v", err)
		}
		if run != "initial" && run != "supplement-run" {
			t.Fatalf("wrong execution: %s", run)
		}
		var input struct {
			RequestID string                    `json:"client_request_id"`
			Sources   []serverapi.ContextSource `json:"context_sources"`
		}
		_ = json.Unmarshal(lookup.Input, &input)
		if len(input.Sources) != 1 || input.Sources[0].Arguments["revision"] != float64(1) {
			t.Fatalf("frozen selection changed: %+v", input)
		}
		raw, _ := json.Marshal(map[string]any{"client_request_id": input.RequestID, "context_attachments": []map[string]any{{"id": "business", "label": "执行时业务数据", "content": current, "update_format": "diff"}}})
		atoms := serverapi.ApplicationAttachmentAtoms(raw)
		for _, atom := range atoms {
			if atom.Value != nil {
				atom.Value.Source["data"].(map[string]any)["context_source"] = "session:pa"
			}
		}
		return atoms, nil
	}}
	model := &queuedIdentityModel{}
	engine.Model = model
	sources := json.RawMessage(`[{"source":"session:pa","arguments":{"revision":1}}]`)
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "initial", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"original input"`), ClientRequestID: "original-request", ContextSources: sources}})
	if reads != 0 {
		t.Fatal("queued input read dynamic data before execution")
	}
	current = "latest after queue"
	if err := engine.Run(ctx, claim); err != nil {
		t.Fatal(err)
	}
	if reads != 1 || len(model.requests) != 1 {
		t.Fatalf("reads=%d model=%d", reads, len(model.requests))
	}
	encoded, _ := json.Marshal(model.requests[0].Messages)
	if !strings.Contains(string(encoded), "latest after queue") || strings.Contains(string(encoded), "before queue") {
		t.Fatalf("model received stale context: %s", encoded)
	}
	evidence, err := sessions.ReadRequestEvidenceAt(workspace, "s1", "original-request")
	if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "initial" {
		t.Fatalf("initial consumption: %+v %v", evidence, err)
	}
	next := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "supplement-run", Kind: "start"})
	owned, err := queue.StartClaim(ctx, workspace, "runner-next", 2, next, json.RawMessage(`{"mode":"executing"}`))
	if err != nil || owned == nil {
		t.Fatalf("owner: %+v %v", owned, err)
	}
	state := runState{ctx: ctx, handle: owned, e: engine, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, claim: next}
	owned.InputContext = state.applicationContext
	if _, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "supplement", Kind: "AppendInput", Payload: json.RawMessage(`{"run_id":"supplement-run","message":"supplement body","client_request_id":"supplement-request","context_sources":[{"source":"session:pa","arguments":{"revision":1}}]}`)}); err != nil {
		t.Fatal(err)
	}
	current = "latest at supplement consumption"
	written, _, err := owned.DrainRunCommands(ctx, "supplement-run", "user-1", false)
	if err != nil || len(written) < 2 || written[len(written)-1].Kind != "message" {
		t.Fatalf("supplement: %+v %v", written, err)
	}
	if _, err = owned.Append(ctx, sessions.Entry{Kind: "compaction", ID: "compacted", ParentID: written[len(written)-1].ID, Message: json.RawMessage(`{"role":"user","content":"summary"}`)}); err != nil {
		t.Fatal(err)
	}
	if err = state.rehydrateAfterCompaction("compacted"); err != nil {
		t.Fatal(err)
	}
	restored, _ := json.Marshal(state.messages)
	if !strings.Contains(string(restored), "latest at supplement consumption") {
		t.Fatalf("compaction lost execution-time source: %s", restored)
	}
	if err = owned.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
		t.Fatal(err)
	}
	evidence, err = sessions.ReadRequestEvidenceAt(workspace, "s1", "supplement-request")
	if err != nil || evidence.Status != "consumed" || evidence.ExecutionID != "supplement-run" {
		t.Fatalf("supplement identity: %+v %v", evidence, err)
	}
	if reads != 2 {
		t.Fatalf("supplement context reads=%d", reads)
	}
	history, err := sessions.ReadRootHistoryAt(workspace, "s1")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := json.Marshal(history.Entries)
	if !strings.Contains(string(body), "latest at supplement consumption") {
		t.Fatal("supplement context not durable")
	}
}

func TestApplicationContextFailureIsDiagnosedWithoutSensitiveValues(t *testing.T) {
	path := filepath.Join(t.TempDir(), "context-trace.jsonl")
	t.Setenv("TRACING_BACKENDS", "jsonl")
	t.Setenv("BLADE_TRACE_JSONL_PATH", path)
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
	tracing, err := observability.NewTracing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	engine, queue, _, _ := childRunFixture(t, false)
	engine.Tracing = tracing
	engine.Model = &queuedIdentityModel{}
	engine.Server = executionContextServer{childServer: engine.Server.(childServer), read: func(context.Context, serverapi.Lookup, string) ([]serverapi.Atom, error) {
		return []serverapi.Atom{serverapi.ContextSourceUnavailable("session:pa")}, nil
	}}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "source-failure", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"private input"`), ContextSources: json.RawMessage(`[{"source":"session:pa","arguments":{"secret":"private-data"}}]`)}})
	if err = engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	if err = tracing.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	text := string(body)
	if !strings.Contains(text, `"event":"context.read.end"`) || !strings.Contains(text, `"status":"unavailable"`) || !strings.Contains(text, `"error_code":"application_context_unavailable"`) || !strings.Contains(text, `"source_id":"session:pa"`) {
		t.Fatalf("source failure hidden: %s", text)
	}
	if strings.Contains(text, "private input") || strings.Contains(text, "private-data") {
		t.Fatal("diagnostics included business payload")
	}
}

func TestRecoveredOwnerKeepsLastConsumedSourceSelectionIncludingEmpty(t *testing.T) {
	for _, scenario := range []string{"changed", "cleared", "removed"} {
		t.Run(scenario, func(t *testing.T) {
			ctx := context.Background()
			engine, queue, workspace, _ := childRunFixture(t, false)
			path := filepath.Join(workspace, "s1", ".blade", "history", "session.jsonl")
			if err := os.WriteFile(path, []byte("{\"kind\":\"session_header\",\"id\":\"s1\",\"log_seq\":1}\n{\"kind\":\"message\",\"id\":\"user-1\",\"log_seq\":2,\"message\":{\"role\":\"user\",\"content\":\"start\"}}\n"), 0600); err != nil {
				t.Fatal(err)
			}
			original := json.RawMessage(`[{"source":"session:pa","arguments":{"selection":"first"}}]`)
			request := runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "context-crash", Kind: "start", Input: &runner.ChatInput{ContextSources: original, ClientRequestID: "first-input"}}
			claim := claimChildRun(t, queue, request)
			raw := engine.Server.(childServer).spec.Raw
			owned, err := queue.StartClaim(ctx, workspace, "old-owner", 2, claim, raw)
			if err != nil || owned == nil {
				t.Fatalf("owner: %v", err)
			}
			initial := serverapi.ApplicationAttachmentAtoms(json.RawMessage(`{"client_request_id":"first-input","context_attachments":[{"id":"business","label":"数据","content":"initial retained value","update_format":"diff"}]}`))
			initial[0].Value.Source["data"].(map[string]any)["context_source"] = "session:pa"
			before, _ := owned.History()
			records, err := contextprojection.Project(initial, before)
			if err != nil {
				t.Fatal(err)
			}
			tip := "user-1"
			for _, record := range records {
				record.ParentID = tip
				written, err := owned.Append(ctx, record)
				if err != nil {
					t.Fatal(err)
				}
				tip = written.ID
			}
			if _, err = owned.Append(ctx, sessions.Entry{Kind: "message", ID: "first-consumed", ParentID: tip, Message: json.RawMessage(`{"role":"user","content":"first"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"first-input"`), "input_run_id": json.RawMessage(`"context-crash"`), "context_sources": original}}); err != nil {
				t.Fatal(err)
			}
			selected := json.RawMessage(`[{"source":"session:pa","arguments":{"selection":"second"}}]`)
			if scenario != "changed" {
				selected = json.RawMessage(`[]`)
			}
			input := map[string]any{"run_id": "context-crash", "message": "switch selection", "client_request_id": "last-input", "received_at": "2026-11-12T01:00:00Z", "time_zone": "Asia/Shanghai", "context_sources": selected}
			if scenario == "removed" {
				input["context_attachments"] = json.RawMessage(`[{"id":"business","label":"数据","content":"","action":"remove"}]`)
			}
			payload, _ := json.Marshal(input)
			if _, err = queue.SendCommand(ctx, "s1", runner.Command{ID: "selection-change", Kind: "AppendInput", Payload: payload}); err != nil {
				t.Fatal(err)
			}
			if _, _, err = owned.DrainRunCommands(ctx, "context-crash", "first-consumed", false); err != nil {
				t.Fatal(err)
			}
			// A failed attempt may leave Context metadata but no actual user record.
			if _, err = owned.Append(ctx, sessions.Entry{Kind: "context", ID: "unconsumed-selection", ParentID: "supplement-selection-change", Extra: map[string]json.RawMessage{"context_sources": json.RawMessage(`[{"source":"session:wrong"}]`), "client_request_id": json.RawMessage(`"not-consumed"`), "input_run_id": json.RawMessage(`"context-crash"`)}}); err != nil {
				t.Fatal(err)
			}
			if err = owned.Close(ctx); err != nil {
				t.Fatal(err)
			}
			history, err := sessions.ReadRootHistoryAt(workspace, "s1")
			if err != nil {
				t.Fatal(err)
			}
			recovered, err := runner.RecoveryRequest(history)
			if err != nil {
				t.Fatal(err)
			}
			reads := 0
			engine.Server = executionContextServer{childServer: engine.Server.(childServer), read: func(_ context.Context, lookup serverapi.Lookup, run string) ([]serverapi.Atom, error) {
				reads++
				var input struct {
					RequestID  string                    `json:"client_request_id"`
					ReceivedAt string                    `json:"received_at"`
					TimeZone   string                    `json:"time_zone"`
					Sources    []serverapi.ContextSource `json:"context_sources"`
				}
				_ = json.Unmarshal(lookup.Input, &input)
				if input.RequestID != "last-input" || input.ReceivedAt != "2026-11-12T01:00:00Z" || input.TimeZone != "Asia/Shanghai" || len(input.Sources) != 1 || input.Sources[0].Arguments["selection"] != "second" {
					t.Fatalf("recovery changed consumed selection: %+v", input)
				}
				value := json.RawMessage(`{"client_request_id":"last-input","context_attachments":[{"id":"business","label":"业务数据","content":"latest second selection","update_format":"diff"}]}`)
				atoms := serverapi.ApplicationAttachmentAtoms(value)
				for _, atom := range atoms {
					atom.Value.Source["data"].(map[string]any)["context_source"] = "session:pa"
				}
				return atoms, nil
			}}
			model := &queuedIdentityModel{}
			engine.Model = model
			if err = engine.Run(ctx, claimChildRun(t, queue, recovered)); err != nil {
				t.Fatal(err)
			}
			want := 1
			if scenario != "changed" {
				want = 0
			}
			if reads != want {
				t.Fatalf("recovery reads=%d want=%d", reads, want)
			}
			if len(model.requests) != 1 {
				t.Fatalf("model requests=%d", len(model.requests))
			}
			if scenario == "changed" {
				body, _ := json.Marshal(model.requests[0].Messages)
				if !strings.Contains(string(body), "latest second selection") {
					t.Fatalf("latest selection missing: %s", body)
				}
			}
			// Reopen another actual owner and exercise the same standard post-compact
			// rehydration used by the loop. Cleared reads retain values; remove stays retired.
			compactClaim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "compact-after-restart", Kind: "start"})
			compactOwner, err := queue.StartClaim(ctx, workspace, "compact-owner", 2, compactClaim, raw)
			if err != nil || compactOwner == nil {
				t.Fatalf("compact owner: %v", err)
			}
			history, err = compactOwner.History()
			if err != nil {
				t.Fatal(err)
			}
			compactState := runState{ctx: ctx, handle: compactOwner, e: engine, claim: compactClaim, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, atoms: applicationContextBaselines(history)}
			if _, err = compactOwner.Append(ctx, sessions.Entry{Kind: "compaction", ID: "after-restart-summary", ParentID: history.ActiveBranch, Message: json.RawMessage(`{"role":"user","content":"summary"}`)}); err != nil {
				t.Fatal(err)
			}
			if err = compactState.rehydrateAfterCompaction("after-restart-summary"); err != nil {
				t.Fatal(err)
			}
			body, _ := json.Marshal(compactState.messages)
			if scenario == "removed" {
				if strings.Contains(string(body), "initial retained value") {
					t.Fatalf("remove revived after compaction: %s", body)
				}
			} else {
				expected := "initial retained value"
				if scenario == "changed" {
					expected = "latest second selection"
				}
				if !strings.Contains(string(body), expected) {
					t.Fatalf("retained value lost after compaction: %s", body)
				}
			}
			if err = compactOwner.EndWithOutcome(ctx, sessions.RunOutcome{Status: "completed"}); err != nil {
				t.Fatal(err)
			}

		})
	}
}
