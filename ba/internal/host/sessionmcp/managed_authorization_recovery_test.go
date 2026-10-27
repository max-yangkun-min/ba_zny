package sessionmcp

import (
	"context"
	"encoding/json"
	"github.com/modelcontextprotocol/go-sdk/mcp"
	"testing"
)

func TestManagedRecoveryBindsRealConnectionAndSurvivesNormalization(t *testing.T) {
	for _, changed := range []string{"", "connection", "app", "operation", "unmanaged", "success"} {
		t.Run(changed, func(t *testing.T) {
			requirement := map[string]any{"connection_id": "connection", "app_id": "app", "operation": "docs_get", "capabilities": []string{"docs_read"}, "execution_id": "untrusted-execution", "request_id": "untrusted-request"}
			a := Admission{Plugin: "connector.builtin.feishu", ManagedArtifactFiles: true, PublicBinding: &PublicBinding{ConnectionID: "connection", AppID: "app"}}
			result := &mcp.CallToolResult{IsError: true, StructuredContent: map[string]any{"ok": false, "error": map[string]any{"authorization_required": requirement}}}
			switch changed {
			case "connection":
				requirement["connection_id"] = "old"
			case "app":
				requirement["app_id"] = "old"
			case "operation":
				requirement["operation"] = "other"
			case "unmanaged":
				a.ManagedArtifactFiles = false
			case "success":
				result.IsError = false
			}
			managedAuthorizationResult(WithInvocation(context.Background(), Invocation{ExecutionID: "real-execution", RequestID: "real-request"}), result, a, "docs_get")
			value := NormalizeResult(result)
			_, present := value.Metadata["connector_authorizations"]
			if present != (changed == "") {
				t.Fatalf("trusted requirement=%v, case=%s", present, changed)
			}
			if changed == "" {
				var payload map[string]any
				if json.Unmarshal([]byte(value.Output), &payload) != nil || payload["connector_authorizations"] == nil {
					t.Fatal(value.Output)
				}
				r := payload["connector_authorizations"].([]any)[0].(map[string]any)
				if r["execution_id"] != "real-execution" || r["request_id"] != "real-request" {
					t.Fatal("untrusted execution origin", r)
				}
			}
		})
	}
}

type localAuthorizationFailure struct{}

func (*localAuthorizationFailure) Error() string { return "补充授权" }
func (*localAuthorizationFailure) ConnectorAuthorization() map[string]any {
	return map[string]any{"connector": "connector.builtin.feishu", "capabilities": []string{"docs_read"}}
}
func TestLocalAdmissionFailureUsesSameStructuredRecovery(t *testing.T) {
	result := authorizationErrorResult(WithInvocation(context.Background(), Invocation{ExecutionID: "local-execution", RequestID: "local-request"}), &localAuthorizationFailure{})
	if result == nil || !result.IsError || NormalizeResult(result).Metadata["connector_authorizations"] == nil {
		t.Fatal(result)
	}
}
