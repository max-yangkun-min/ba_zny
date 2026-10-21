package tools

import (
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/codemode"
)

func TestCompletedCallEvidenceExcludesFailedAndUnconfirmedCalls(t *testing.T) {
	calls := []codemode.Record{{ID: "1", Status: "completed"}, {ID: "2", Status: "tool_error"}, {ID: "3", Status: "interrupted"}, {ID: "4", Status: "stop_unconfirmed"}, {ID: "5", Status: "completed"}}
	byCall := map[string][]sessionmcp.Evidence{}
	for _, call := range calls {
		byCall[call.ID] = []sessionmcp.Evidence{{ID: call.ID}}
	}
	byCall["unrecorded"] = []sessionmcp.Evidence{{ID: "unrecorded"}}
	want := []sessionmcp.Evidence{{ID: "1"}, {ID: "5"}}
	if got := completedCallEvidence(calls, byCall); !reflect.DeepEqual(got, want) {
		t.Fatalf("evidence = %#v", got)
	}
}
