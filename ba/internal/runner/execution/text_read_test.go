package execution

import (
	"context"
	"encoding/json"

	"testing"
)

const textPageReply = `{"content":"     3\tthird","content_chars":12,"total_lines":90000,"checksum":"the-whole-file"}`

func checkTextReadCall(t *testing.T, method any, params map[string]any) {
	t.Helper()
	if method != "read_text" || params["path"] != "/work/big.csv" || params["agent_access"] != true || params["offset"] != float64(2) || params["limit"] != float64(1) || params["max_bytes"] != nil {
		t.Fatalf("not a paged text read: method=%v params=%v", method, params)
	}
}

func TestSandboxTextReadUsesPageRPC(t *testing.T) {
	ok := true
	address := fakeDaemon(t, func(req map[string]any) []Frame {
		checkTextReadCall(t, req["method"], req["params"].(map[string]any))
		return []Frame{{ID: req["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(textPageReply)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	page, err := (&sandbox{client: client}).ReadText(context.Background(), "/work/big.csv", 2, 1)
	if err != nil || page.TotalLines != 90000 || page.Checksum != "the-whole-file" {
		t.Fatalf("page=%+v error=%v", page, err)
	}
}
