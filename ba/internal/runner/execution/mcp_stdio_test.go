package execution

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestStdioLargeArgumentUsesBoundedOrderedWrites(t *testing.T) {
	expected := bytes.Repeat([]byte("large document "), 170000)
	received := make(chan []byte, 1)
	var combined []byte
	ok := true
	handler := func(request map[string]any) []Frame {
		if request["method"] != daemonrpc.MethodMCPWrite {
			t.Errorf("unexpected method %v", request["method"])
		}
		params := request["params"].(map[string]any)
		data, err := base64.StdEncoding.DecodeString(params["data"].(string))
		if err != nil {
			t.Error(err)
		}
		if len(data) > 512<<10 {
			t.Error("write exceeds daemon budget")
		}
		combined = append(combined, data...)
		if len(combined) == len(expected) {
			received <- append([]byte(nil), combined...)
		}
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: json.RawMessage(`{"written":true}`)}}
	}
	binding, _ := fakeRuntimeBinding(t, handler)
	client, err := DialBSSRuntime(context.Background(), binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	ready := make(chan struct{})
	close(ready)
	pipe := &stdioPipe{client: client, id: "plugin", ready: ready, done: make(chan struct{})}
	count, err := pipe.Write(expected)
	if err != nil || count != len(expected) {
		t.Fatalf("write=%d %v", count, err)
	}
	actual := <-received
	if !bytes.Equal(actual, expected) {
		t.Fatal("stdio argument reordered or truncated")
	}
}

func TestStdioRequiresExplicitWriteAndCloseAcknowledgements(t *testing.T) {
	for _, reject := range []string{"write", "close"} {
		t.Run(reject, func(t *testing.T) {
			ok := true
			openID := ""
			binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
				id := request["id"].(string)
				switch request["method"] {
				case daemonrpc.MethodMCPOpen:
					openID = id
					return []Frame{{ID: id, Type: "output"}}
				case daemonrpc.MethodMCPWrite:
					return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"written":false}`)}}
				case daemonrpc.MethodMCPClose:
					reply := json.RawMessage(`{"closed":true}`)
					if reject == "close" {
						reply = json.RawMessage(`{"closed":false}`)
					}
					return []Frame{{ID: id, Type: "result", OK: &ok, Result: reply}, {ID: openID, Type: "result", OK: &ok, Result: json.RawMessage(`{"closed":true}`)}}
				}
				return nil
			})
			pipe, err := OpenSandboxStdio(context.Background(), MCPBinding{Runtime: &binding}, StdioCommand{Command: "cat"})
			if err != nil {
				t.Fatal(err)
			}
			defer pipe.Close()
			if reject == "write" {
				if n, err := pipe.Write([]byte("data")); err == nil || n != 0 {
					t.Fatalf("unconfirmed write accepted: %d %v", n, err)
				}
			} else {
				if err := pipe.Close(); err == nil {
					t.Fatal("unconfirmed close accepted")
				}
			}
		})
	}
}
