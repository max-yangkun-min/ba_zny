package tools

import (
	"encoding/json"
	"reflect"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/runner/codemode"
)

func TestCodeModeRecoverySurvivesHostHTTPMetadataAndProgramCatch(t *testing.T) {
	// A caught program error need not appear in printed outputs. Its real
	// invocation metadata is collected independently and survives JSON transport.
	var metadata map[string]any
	_ = json.Unmarshal([]byte(`{"connector_authorizations":[{"connector":"connector.builtin.feishu","execution_id":"real-execution","request_id":"real-request","connection_id":"current","operation":"docs_get","capabilities":["docs_read"]}]}`), &metadata)
	result := codemode.Result{Status: "completed", Outputs: []any{"handled"}, ConnectorAuthorizations: connectorAuthorizations(metadata)}
	body, _ := json.Marshal(result)
	var restored codemode.Result
	if json.Unmarshal(body, &restored) != nil || len(restored.ConnectorAuthorizations) != 1 || restored.ConnectorAuthorizations[0]["operation"] != "docs_get" || restored.ConnectorAuthorizations[0]["execution_id"] != "real-execution" || restored.ConnectorAuthorizations[0]["request_id"] != "real-request" {
		t.Fatal(string(body))
	}
	if len(connectorAuthorizations(nil)) != 0 {
		t.Fatal("ordinary results became consent")
	}
}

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
