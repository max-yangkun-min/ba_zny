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
