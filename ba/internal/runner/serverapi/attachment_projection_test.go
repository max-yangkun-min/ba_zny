package serverapi_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	projector "github.com/blade-hq/blade-agent/ba/internal/runner/context"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

func TestMessageAttachmentsSurvivePrepareAndProjectOnce(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var lookup serverapi.Lookup
		if err := json.NewDecoder(r.Body).Decode(&lookup); err != nil {
			t.Error(err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"spec": lookup.Input})
	}))
	defer endpoint.Close()
	client, err := serverapi.New(endpoint.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	prepare := func(input string) serverapi.PreparedRun {
		got, err := client.PrepareRun(context.Background(), serverapi.Lookup{Input: json.RawMessage(input)})
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	first := prepare(`{"client_request_id":"r1","context_attachments":[{"id":"a","label":"报告","content":"完整结果","data":{"status":"succeeded"}}]}`)
	history := sessions.History{}
	records, err := projector.Project(first.Atoms, history)
	if err != nil || len(records) != 1 || !strings.Contains(string(records[0].Message), "完整结果") {
		t.Fatalf("records=%+v err=%v", records, err)
	}
	history.Entries = records
	history.ActiveBranch = records[0].ID
	if got, err := projector.Project(first.Atoms, history); err != nil || len(got) != 0 {
		t.Fatalf("duplicate: %+v %v", got, err)
	}
	next := prepare(`{"message":"下一条","client_request_id":"r2"}`)
	if len(next.Spec.ContextAttachments) != 0 {
		t.Fatal("new message inherited receipt")
	}
	if got, err := projector.Project(next.Atoms, history); err != nil || len(got) != 0 {
		t.Fatalf("plain message changed old receipt: %+v %v", got, err)
	}
	second := prepare(`{"client_request_id":"r3","context_attachments":[{"id":"b","label":"第二份","content":"独立快照"}]}`)
	got, err := projector.Project(second.Atoms, history)
	if err != nil || len(got) != 1 {
		t.Fatalf("second receipt: %+v %v", got, err)
	}
}

func TestTextAttachmentsUseSessionProjectionAndRestoreBaseline(t *testing.T) {
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var lookup serverapi.Lookup
		if err := json.NewDecoder(r.Body).Decode(&lookup); err != nil {
			t.Error(err)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"spec": lookup.Input})
	}))
	defer endpoint.Close()
	client, err := serverapi.New(endpoint.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	prepare := func(content string) []serverapi.Atom {
		input, _ := json.Marshal(map[string]any{"client_request_id": content, "context_attachments": []any{map[string]any{"id": "directory", "label": "工作目录", "content": content, "update_format": "diff"}}})
		result, err := client.PrepareRun(context.Background(), serverapi.Lookup{Input: input})
		if err != nil {
			t.Fatal(err)
		}
		return result.Atoms
	}
	first := prepare("# 工作目录\n- W1 报告 进行中\n- W2 合同复核 待处理\n- W3 预算汇总 已归档\n- W4 供应商清单 待确认\n- W5 季度复盘 已排期\n- W6 风险台账 审阅中\n- W7 客户回访 已完成\n- W8 月度对账 进行中")
	history := sessions.History{}
	records, err := projector.Project(first, history)
	if err != nil || len(records) != 1 {
		t.Fatalf("first: %+v %v", records, err)
	}
	if strings.Contains(string(records[0].Message), `\"content\"`) {
		t.Fatal("text rendered as JSON")
	}
	history.Entries = records
	history.ActiveBranch = records[0].ID
	if got, err := projector.Project(first, history); err != nil || len(got) != 0 {
		t.Fatalf("duplicate: %+v %v", got, err)
	}
	next := prepare("# 工作目录\n- W1 报告 已完成\n- W2 合同复核 待处理\n- W3 预算汇总 已归档\n- W4 供应商清单 待确认\n- W5 季度复盘 已排期\n- W6 风险台账 审阅中\n- W7 客户回访 已完成\n- W8 月度对账 进行中")
	changed, err := projector.Project(next, history)
	if err != nil || len(changed) != 1 {
		t.Fatalf("change: %+v %v", changed, err)
	}
	var metadata map[string]any
	_ = json.Unmarshal(changed[0].Extra["data"], &metadata)
	if metadata["update_format"] != "diff" {
		t.Fatalf("not a diff: %+v", metadata)
	}
	// Losing visible history requires a complete new baseline, not a patch.
	restored, err := projector.Project(next, sessions.History{})
	if err != nil || len(restored) != 1 {
		t.Fatalf("restore: %+v %v", restored, err)
	}
	_ = json.Unmarshal(restored[0].Extra["data"], &metadata)
	if metadata["update_format"] != "snapshot" {
		t.Fatal("missing baseline restored as patch")
	}
}

func TestContinuationAttachmentsOverrideFrozenBatch(t *testing.T) {
	var frozen []serverapi.Atom
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var lookup serverapi.Lookup
		if err := json.NewDecoder(r.Body).Decode(&lookup); err != nil {
			t.Error(err)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"spec": lookup.Input, "atoms": frozen, "contexts_frozen": true})
	}))
	defer endpoint.Close()
	client, err := serverapi.New(endpoint.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	prepare := func(content string) []serverapi.Atom {
		input, _ := json.Marshal(map[string]any{"start_reason": "ask-user-resume", "context_attachments": []any{
			map[string]any{"id": "events", "content": content, "update_format": "snapshot"},
		}})
		result, err := client.PrepareRun(context.Background(), serverapi.Lookup{Input: input, Resume: true})
		if err != nil {
			t.Fatal(err)
		}
		return result.Atoms
	}
	old := prepare("用户完成报销")
	for _, atom := range old {
		if atom.Status == "present" {
			frozen = append(frozen, atom)
		}
	}
	frozen = append(frozen, serverapi.Atom{Name: "profile", Order: 10, Status: "present", UpdateFormat: "snapshot", Value: &serverapi.ContextValue{
		Content: "用户背景", Source: map[string]any{"kind": "profile", "key": "user", "form": "snapshot", "version": 1},
	}})
	history := sessions.History{}
	appendProjection := func(atoms []serverapi.Atom, want int) {
		t.Helper()
		records, err := projector.Project(atoms, history)
		if err != nil || len(records) != want {
			t.Fatalf("records=%+v, want %d, err=%v", records, want, err)
		}
		for _, record := range records {
			record.ParentID = history.ActiveBranch
			history.Entries = append(history.Entries, record)
			history.ActiveBranch = record.ID
		}
	}
	appendProjection(old, 1)
	current := prepare("用户暂停水费")
	count := 0
	for _, atom := range current {
		if atom.Name == "application-text:events" {
			count++
			if atom.Value.Content != "用户暂停水费" {
				t.Fatalf("continuation kept stale batch: %+v", atom)
			}
		}
	}
	if count != 1 {
		t.Fatalf("same contribution supplied %d times", count)
	}
	appendProjection(current, 2) // Keep the unrelated frozen profile alongside the new batch.
	appendProjection(current, 0) // Retrying this prepared answer must not replay either batch.
}

func TestApplicationContextRevocationSurvivesCompactionAndFrozenRetries(t *testing.T) {
	for _, compactFirst := range []bool{false, true} {
		t.Run(fmt.Sprint("compacted=", compactFirst), func(t *testing.T) {
			history := sessions.History{}
			atoms := func(request, content string, removed bool) []serverapi.Atom {
				attachment := map[string]any{"id": "board", "label": "Board", "content": content}
				if removed {
					attachment["action"] = "remove"
				} else {
					attachment["update_format"] = "diff"
					if request == "new" {
						attachment["action"] = "restore"
					}
				}
				input, _ := json.Marshal(map[string]any{"client_request_id": request, "context_attachments": []any{attachment}})
				return serverapi.ApplicationAttachmentAtoms(input)
			}
			appendEntry := func(entry sessions.Entry) {
				entry.ParentID = history.ActiveBranch
				history.Entries = append(history.Entries, entry)
				history.ActiveBranch = entry.ID
			}
			project := func(a []serverapi.Atom, want int) []sessions.Entry {
				t.Helper()
				entries, err := projector.Project(a, history)
				if err != nil || len(entries) != want {
					t.Fatalf("records=%+v want=%d err=%v", entries, want, err)
				}
				for _, entry := range entries {
					appendEntry(entry)
				}
				return entries
			}
			compact := func(id string) {
				appendEntry(sessions.Entry{ID: id, Kind: "compaction", Message: json.RawMessage(`{"role":"user","content":"summary"}`)})
			}
			old := atoms("old", "retired board contents", false)
			project(old, 1)
			unchanged := atoms("unchanged", "retired board contents", false)
			project(unchanged, 0)
			appendEntry(sessions.Entry{ID: "unchanged-input", Kind: "message", Message: json.RawMessage(`{"role":"user","content":"same context"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"unchanged"`)}})
			if compactFirst {
				compact("before-remove")
			}
			remove := atoms("remove", "", true)
			if len(remove) != 1 || remove[0].Status != "absent" {
				t.Fatalf("remove atoms=%+v", remove)
			}
			removed := project(remove, 1)
			var data map[string]any
			json.Unmarshal(removed[0].Extra["data"], &data)
			if data["action"] != "removed" || data["full_content"] != nil {
				t.Fatal(data)
			}
			project(remove, 0)
			project(unchanged, 0) // No new snapshot was needed when this input originally ran.
			project(old, 0)       // A frozen/retried older request must not resurrect its value.
			project(nil, 0)       // Missing keys do not request any update or deletion.
			compact("after-remove")
			project(remove, 0)
			project(old, 0)
			project(atoms("queued-before-removal", "stale queued value", false), 0)
			restored := project(atoms("new", "current board contents", false), 1)
			json.Unmarshal(restored[0].Extra["data"], &data)
			if data["reason"] != "restored" || data["update_format"] != "snapshot" {
				t.Fatal(data)
			}
			project(remove, 0) // An old removal retry must not delete a newer explicit value.
			compact("after-restore")
			rehydrated := project(unchanged, 1)
			if !strings.Contains(string(rehydrated[0].Message), "current board contents") || strings.Contains(string(rehydrated[0].Message), "retired board contents") {
				t.Fatalf("stale rehydration: %s", rehydrated[0].Message)
			}
		})
	}
}

func TestApplicationContextRevocationWithoutVisibleBaseline(t *testing.T) {
	remove := serverapi.ApplicationAttachmentAtoms(json.RawMessage(`{"command_id":"remove","context_attachments":[{"id":"board","label":"Board","content":"","action":"remove"}]}`))
	records, err := projector.Project(remove, sessions.History{})
	if err != nil || len(records) != 1 {
		t.Fatalf("remove=%+v err=%v", records, err)
	}
	history := sessions.History{Entries: records, ActiveBranch: records[0].ID}
	if next, err := projector.Project(remove, history); err != nil || len(next) != 0 {
		t.Fatalf("repeated removal=%+v err=%v", next, err)
	}
	fresh := serverapi.ApplicationAttachmentAtoms(json.RawMessage(`{"command_id":"new","context_attachments":[{"id":"board","label":"Board","content":"new value","update_format":"snapshot","action":"restore"}]}`))
	if next, err := projector.Project(fresh, history); err != nil || len(next) != 1 || !strings.Contains(string(next[0].Message), "new value") {
		t.Fatalf("restore=%+v err=%v", next, err)
	}
}

func TestExecutionTimeContextRefreshDoesNotTreatOriginalRequestIdentityAsSnapshotAge(t *testing.T) {
	makeAtoms := func(request, content string, dynamic bool) []serverapi.Atom {
		raw, _ := json.Marshal(map[string]any{"client_request_id": request, "context_attachments": []map[string]any{{"id": "memory", "label": "业务资料", "content": content, "update_format": "diff"}}})
		atoms := serverapi.ApplicationAttachmentAtoms(raw)
		if dynamic {
			for _, atom := range atoms {
				atom.Value.Source["data"].(map[string]any)["context_source"] = "session:app"
			}
		}
		return atoms
	}
	history := sessions.History{}
	appendAtoms := func(atoms []serverapi.Atom, want int) {
		t.Helper()
		records, err := projector.Project(atoms, history)
		if err != nil || len(records) != want {
			t.Fatalf("projection: %+v %v, want %d", records, err, want)
		}
		for _, record := range records {
			record.ParentID = history.ActiveBranch
			history.Entries = append(history.Entries, record)
			history.ActiveBranch = record.ID
		}
	}
	appendUser := func(id string) {
		entry := sessions.Entry{Kind: "message", ID: id, ParentID: history.ActiveBranch, Message: json.RawMessage(`{"role":"user","content":"input"}`), Extra: map[string]json.RawMessage{"client_request_id": json.RawMessage(`"` + id + `"`)}}
		history.Entries = append(history.Entries, entry)
		history.ActiveBranch = id
	}
	appendAtoms(makeAtoms("first", "first snapshot", false), 1)
	appendUser("first")
	appendAtoms(makeAtoms("second", "second snapshot", false), 1)
	appendUser("second")
	appendAtoms(makeAtoms("first", "first snapshot", false), 0) // A frozen input still cannot restore an older snapshot.
	appendAtoms(makeAtoms("first", "fresh execution-time value", true), 1)
	appendAtoms(makeAtoms("first", "fresh execution-time value", true), 0)
	removed := makeAtoms("first", "", true)
	removed[0].Status = "absent"
	appendAtoms(removed, 1)
	appendAtoms(makeAtoms("first", "fresh but not explicitly restored", true), 0)
}
