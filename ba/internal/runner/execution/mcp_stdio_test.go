package execution

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"testing"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func TestSandboxServiceHostname(t *testing.T) {
	tests := []struct {
		name, target, want string
	}{
		{name: "host port", target: "sandbox.internal:9090", want: "sandbox.internal"},
		{name: "http URL", target: "https://sandbox.example.test:9443", want: "sandbox.example.test"},
		{name: "grpc DNS target", target: "dns:///sandbox.internal:9090", want: "sandbox.internal"},
		{name: "IPv6", target: "[2001:db8::1]:9090", want: "2001:db8::1"},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			got, err := sandboxServiceHostname(test.target)
			if err != nil || got != test.want {
				t.Fatalf("sandboxServiceHostname(%q)=(%q,%v), want %q", test.target, got, err, test.want)
			}
		})
	}
}

func TestStdioLargeArgumentUsesBoundedOrderedTCPWrites(t *testing.T) {
	expected := bytes.Repeat([]byte("large document "), 170000)
	received := make(chan []byte, 1)
	var combined []byte
	ok := true
	address := fakeDaemon(t, func(request map[string]any) []Frame {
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
	})
	client, err := Dial(context.Background(), address, "token")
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
