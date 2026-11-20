package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestWorkspaceSelectionWaitsForConfirmedToolResultOnLiveAndReload(t *testing.T) {
	for _, confirmed := range []bool{false, true} {
		t.Run(map[bool]string{false: "failed", true: "confirmed"}[confirmed], func(t *testing.T) {
			ctx := context.Background()
			workspace := t.TempDir()
			for _, part := range []string{"workspace", ".blade/history"} {
				if err := os.MkdirAll(filepath.Join(workspace, "s1", part), 0700); err != nil {
					t.Fatal(err)
				}
			}
			writer, err := sessions.OpenWriter(workspace, "s1", nil)
			if err != nil {
				t.Fatal(err)
			}
			defer writer.Close()
			change := json.RawMessage(`{"from":"/old","to":"/new","source":"tool:CD"}`)
			pending, err := writer.Append(ctx, sessions.Entry{ID: "workspace-1", Kind: "workspace_change", LoopName: "root", Extra: map[string]json.RawMessage{"data": change, "requires_confirmation": json.RawMessage(`true`)}})
			if err != nil {
				t.Fatal(err)
			}
			reader := RunnerLogReader{Workspace: workspace, SessionID: "s1"}
			before, err := reader.Read(ctx, 0)
			if err != nil {
				t.Fatal(err)
			}
			if count := confirmedWorkspaceNotifications(before); count != 0 {
				t.Fatalf("prepared workspace emitted %d selections before confirmation", count)
			}
			pendingMap := map[string]any{"id": "workspace-1", "kind": "workspace_change", "loop_name": "root", "requires_confirmation": true, "data": map[string]any{"from": "/old", "to": "/new", "source": "tool:CD"}}
			turns, err := projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(projections.HistoryInput{Entries: []map[string]any{pendingMap}})
			if err != nil || len(turns) != 0 {
				t.Fatalf("prepared history turns=%d err=%v", len(turns), err)
			}
			message := map[string]any{"role": "tool", "name": "CD", "tool_call_id": "cd-1", "content": "change failed", "_error": true}
			if confirmed {
				message["content"], message["_error"], message["_workspace_changed"] = "changed", false, true
				message["_workspace_change"] = pendingMap["data"]
				message["_workspace_change_entry_id"] = "workspace-1"
			}
			raw, _ := json.Marshal(message)
			if _, err := writer.Append(ctx, sessions.Entry{ID: "cd-result", ParentID: "workspace-1", Kind: "message", LoopName: "root", Message: raw}); err != nil {
				t.Fatal(err)
			}
			want := 0
			if confirmed {
				want = 1
			}
			live, err := reader.Read(ctx, pending.LogSeq)
			if err != nil || confirmedWorkspaceNotifications(live) != want {
				t.Fatalf("live selections=%d want=%d err=%v", confirmedWorkspaceNotifications(live), want, err)
			}
			reloaded := RunnerLogReader{Workspace: workspace, SessionID: "s1"}
			history, err := reloaded.Read(ctx, 0)
			if err != nil || confirmedWorkspaceNotifications(history) != want {
				t.Fatalf("reload selections=%d want=%d err=%v", confirmedWorkspaceNotifications(history), want, err)
			}
			turns, err = projections.NewBuilder(projections.BuilderOptions{}).ProjectHistory(projections.HistoryInput{Entries: []map[string]any{pendingMap, {"id": "cd-result", "kind": "message", "loop_name": "root", "message": message}}})
			if err != nil || len(turns) != want {
				t.Fatalf("history turns=%d want=%d err=%v", len(turns), want, err)
			}
			if confirmed && turns[0].TurnID != "workspace-1" {
				t.Fatalf("workspace notification identity=%s", turns[0].TurnID)
			}
		})
	}
}

func confirmedWorkspaceNotifications(records []map[string]any) int {
	count := 0
	for _, record := range records {
		events, _ := record["events"].([]map[string]any)
		for _, event := range events {
			if event["type"] != "log:notification" {
				continue
			}
			payload, _ := event["payload"].(map[string]any)
			inner, _ := payload["event"].(map[string]any)
			if inner["type"] != "workspace:changed" {
				continue
			}
			data, _ := inner["payload"].(map[string]any)
			if change, _ := data["workspace_change"].(map[string]any); change != nil {
				count++
			}
		}
	}
	return count
}
