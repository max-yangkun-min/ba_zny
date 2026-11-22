package serverapi

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	dto "github.com/prometheus/client_model/go"
)

func TestSubagentRosterNormalizesSnapshotsAndReportsFailure(t *testing.T) {
	present := `{"status":"present","value":{"content":"worker list"}}`
	var response atomic.Value
	response.Store(present)
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body := response.Load().(string)
		if body == "" {
			http.Error(w, "private database message", 503)
			return
		}
		w.Write([]byte(body))
	}))
	defer gateway.Close()
	c, err := New(gateway.URL, make([]byte, 32))
	if err != nil {
		t.Fatal(err)
	}
	c.EnablePluginGateway(gateway.URL)
	ctx := context.Background()
	count := func(outcome string) float64 {
		t.Helper()
		var data dto.Metric
		if err := replacementOutcomes.WithLabelValues("subagents:roster", outcome).Write(&data); err != nil {
			t.Fatal(err)
		}
		return data.GetCounter().GetValue()
	}
	for _, tc := range []struct{ suffix, outcome, status, content string }{
		{present, "ok_nonempty", "present", "worker list"},
		{`{"status":"absent"}`, "ok_empty", "absent", ""},
		{"", "unavailable", "present", "暂不可用"},
	} {
		response.Store(tc.suffix)
		before := count(tc.outcome)
		atom, err := c.SubagentRoster(ctx, Lookup{SessionID: "s1"})
		if err != nil || atom.Status != tc.status || atom.UpdateFormat != "snapshot" || atom.Value == nil ||
			atom.Value.Display["title"] != "子智能体" || !strings.Contains(atom.Value.Content.(string), tc.content) ||
			strings.Contains(atom.Value.Content.(string), "private database message") ||
			atom.Value.Source["data"].(map[string]any)["replace_previous"] != true ||
			count(tc.outcome) != before+1 {
			t.Fatalf("%s: %+v %v", tc.outcome, atom, err)
		}
	}
	cancelled, cancel := context.WithCancel(ctx)
	cancel()
	before := count("unavailable")
	if _, err := c.SubagentRoster(cancelled, Lookup{SessionID: "s1"}); err != context.Canceled || count("unavailable") != before {
		t.Fatalf("parent cancellation treated as degradation: %v", err)
	}
}
