package execution

import (
	"bufio"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net"
	"testing"
	"time"
)

func fakeDaemon(t *testing.T, answer func(map[string]any) []Frame) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { listener.Close() })
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		scanner := bufio.NewScanner(conn)
		scanner.Buffer(make([]byte, 64*1024), 1<<20)
		for scanner.Scan() {
			var request map[string]any
			if json.Unmarshal(scanner.Bytes(), &request) != nil {
				return
			}
			for _, frame := range answer(request) {
				data, _ := json.Marshal(frame)
				var header [4]byte
				binary.BigEndian.PutUint32(header[:], uint32(len(data)))
				conn.Write(header[:])
				conn.Write(data)
			}
		}
	}()
	return listener.Addr().String()
}

func TestCallAndStopConfirmation(t *testing.T) {
	ok := true
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		if request["token"] != "sandbox-secret" {
			t.Errorf("wrong token: %#v", request)
		}
		id := request["id"].(string)
		if request["method"] == "cancel_execution" {
			return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"stopped":false}`)}}
		}
		return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{"content_base64":"aGk="}`)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	result, err := client.Call(context.Background(), "one", "read_file", map[string]string{"path": "a"}, nil)
	if err != nil || string(result) != `{"content_base64":"aGk="}` {
		t.Fatalf("result=%s err=%v", result, err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := client.Cancel(ctx, "two", "exec"); !errors.Is(err, ErrStopUnconfirmed) {
		t.Fatalf("cancel must require stopped=true, got %v", err)
	}
}

func TestSandboxExecuteCancelAcknowledgement(t *testing.T) {
	for _, stopped := range []bool{true, false} {
		t.Run(map[bool]string{true: "stopped", false: "unconfirmed"}[stopped], func(t *testing.T) {
			ok := true
			started := make(chan struct{}, 1)
			address := fakeDaemon(t, func(request map[string]any) []Frame {
				id := request["id"].(string)
				switch request["method"] {
				case "prepare_execution":
					return []Frame{{ID: id, Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}}
				case "execute_command":
					started <- struct{}{}
					return nil
				case "cancel_execution":
					result, _ := json.Marshal(map[string]bool{"stopped": stopped})
					return []Frame{{ID: id, Type: "result", OK: &ok, Result: result}}
				}
				return nil
			})
			client, err := Dial(context.Background(), address, "token")
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			go func() { <-started; cancel() }()
			_, err = (&sandbox{client: client}).Execute(ctx, Command{Text: "sleep 10", Timeout: time.Second}, nil)
			if stopped && !errors.Is(err, context.Canceled) || !stopped && !errors.Is(err, ErrStopUnconfirmed) {
				t.Fatalf("stopped=%v, err=%v", stopped, err)
			}
		})
	}
}
