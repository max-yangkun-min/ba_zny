package serverapi_test

import (
	"context"
	"encoding/json"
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
	first := prepare("# 工作目录\n- W1 报告 进行中")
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
	next := prepare("# 工作目录\n- W1 报告 已完成")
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
