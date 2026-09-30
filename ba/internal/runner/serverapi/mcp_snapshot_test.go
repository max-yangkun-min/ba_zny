package serverapi

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestMCPFrozenSnapshotReachesWorkerQueries(t *testing.T) {
	snapshot := json.RawMessage(`{"sources":[{"id":"sdk","exposure":"eager"}],"catalogs":{"sdk":{"tools":[{"name":"initial"}]}}}`)
	count := 0
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		count++
		var request map[string]json.RawMessage
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Fatal(err)
		}
		var got, want any
		_ = json.Unmarshal(request["mcp_tool_snapshot"], &got)
		_ = json.Unmarshal(snapshot, &want)
		encoded, _ := json.Marshal(got)
		expected, _ := json.Marshal(want)
		if string(encoded) != string(expected) {
			t.Errorf("%s snapshot=%s", r.URL.Path, encoded)
		}
		_, _ = w.Write([]byte(`{}`))
	}))
	defer endpoint.Close()
	client, _ := New(endpoint.URL, make([]byte, 32))
	ctx := WithMCPToolSnapshot(context.Background(), "s1", snapshot)
	lookup := Lookup{SessionID: "s1", UserID: "alice"}
	if _, err := client.GetRunSpec(ctx, lookup); err != nil {
		t.Fatal(err)
	}
	if _, err := client.GetChildSpec(ctx, lookup, "agent:1", "do task", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := client.LoadContextAtoms(ctx, lookup); err != nil {
		t.Fatal(err)
	}
	if _, err := client.CallPlatformTool(ctx, lookup, "root", "mcp_sdk:initial", "call", nil); err != nil {
		t.Fatal(err)
	}
	if count != 4 {
		t.Fatalf("requests=%d", count)
	}
	if _, err := client.GetChildSpec(ctx, Lookup{SessionID: "s2", UserID: "alice"}, "agent:1", "do task", ""); err == nil {
		t.Fatal("cross-session snapshot accepted")
	}
	if count != 4 {
		t.Fatal("cross-session request reached server")
	}
}
