package execution

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"testing"
	"time"
)

func TestBSSRuntimeCallAndStopConfirmation(t *testing.T) {
	for _, stopped := range []bool{true, false} {
		t.Run(map[bool]string{true: "confirmed", false: "unconfirmed"}[stopped], func(t *testing.T) {
			ok := true
			binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
				id := request["id"].(string)
				if request["method"] == "cancel_execution" {
					raw, _ := json.Marshal(map[string]bool{"stopped": stopped})
					return []Frame{{ID: id, Type: "result", OK: &ok, Result: raw}}
				}
				return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"content_base64":"aGk="}`)}}
			})
			client, err := DialBSSRuntime(context.Background(), binding)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			result, err := client.Call(context.Background(), "one", "read_file", daemonrpc.ReadFileParams{Path: "a"}, nil)
			if err != nil || result.GetReadFile() == nil || string(result.GetReadFile().Data) != "hi" {
				t.Fatalf("result=%s err=%v", result, err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			err = client.Cancel(ctx, "two", "exec")
			if stopped && err != nil || !stopped && !errors.Is(err, ErrStopUnconfirmed) {
				t.Fatalf("stopped=%v err=%v", stopped, err)
			}
		})
	}
}
