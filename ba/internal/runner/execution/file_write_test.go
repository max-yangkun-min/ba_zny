package execution

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"

	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/daemonrpc"
)

type fileWriteRecorder struct {
	params  map[string]any
	content []byte
	methods []string
}

func (r *fileWriteRecorder) reply(t *testing.T, method string, params map[string]any) json.RawMessage {
	t.Helper()
	r.methods = append(r.methods, method)
	switch method {
	case "begin_file_write":
		r.params, r.content = params, nil
		if _, exists := params["content_base64"]; exists {
			t.Error("begin must not carry file content")
		}
		return json.RawMessage(`{"write_id":"upload-1"}`)
	case "write_file_chunk":
		if params["write_id"] != "upload-1" || params["offset"] != float64(len(r.content)) {
			t.Errorf("invalid chunk handle or offset: %v", params)
		}
		data, err := base64.StdEncoding.DecodeString(params["content_base64"].(string))
		if err != nil || len(data) == 0 || len(data) > fileChunkBytes {
			t.Errorf("invalid chunk: bytes=%d err=%v", len(data), err)
		}
		r.content = append(r.content, data...)
		return json.RawMessage(fmt.Sprintf(`{"next_offset":%d}`, len(r.content)))
	case "commit_file_write":
		digest := sha256.Sum256(r.content)
		if params["write_id"] != "upload-1" || r.params["size"] != float64(len(r.content)) || r.params["sha256"] != hex.EncodeToString(digest[:]) {
			t.Errorf("commit with wrong handle, size or digest: %v / %v", params, r.params)
		}
		return json.RawMessage(`{"written":true}`)
	default:
		t.Errorf("unexpected write method: %s", method)
		return json.RawMessage(`{}`)
	}
}

func TestFileWriteRejectsMalformedRepliesAndAborts(t *testing.T) {
	for _, tc := range []struct{ name, method, reply string }{
		{"missing-handle", "begin_file_write", `{}`},
		{"empty-handle", "begin_file_write", `{"write_id":""}`},
		{"wrong-handle-type", "begin_file_write", `{"write_id":1}`},
		{"malformed-begin", "begin_file_write", `{"write_id":`},
		{"missing-offset", "write_file_chunk", `{}`},
		{"null-offset", "write_file_chunk", `{"next_offset":null}`},
		{"negative-offset", "write_file_chunk", `{"next_offset":-1}`},
		{"duplicate-offset", "write_file_chunk", `{"next_offset":0}`},
		{"skipped-offset", "write_file_chunk", `{"next_offset":5}`},
		{"fractional-offset", "write_file_chunk", `{"next_offset":4.0}`},
		{"string-offset", "write_file_chunk", `{"next_offset":"4"}`},
		{"malformed-chunk", "write_file_chunk", `{"next_offset":`},
		{"missing-written", "commit_file_write", `{}`},
		{"false-written", "commit_file_write", `{"written":false}`},
		{"null-written", "commit_file_write", `{"written":null}`},
		{"wrong-written-type", "commit_file_write", `{"written":"true"}`},
		{"malformed-commit", "commit_file_write", `{"written":`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var methods []string
			err := writeLegacyFileChunks(context.Background(), daemonrpc.BeginFileWriteParams{Path: "a"}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
				methods = append(methods, method)
				if method == tc.method {
					return json.RawMessage(tc.reply), nil
				}
				return validWriteReply(method), nil
			})
			if err == nil || errors.Is(err, ErrResultUnknown) != (tc.method == "commit_file_write") {
				t.Fatalf("err=%v", err)
			}
			want := []string{"begin_file_write"}
			if tc.method != "begin_file_write" {
				want = append(want, "write_file_chunk")
				if tc.method == "commit_file_write" {
					want = append(want, "commit_file_write")
				}
				want = append(want, "abort_file_write")
			}
			if !reflect.DeepEqual(methods, want) {
				t.Fatalf("methods=%v want=%v", methods, want)
			}
		})
	}
}

func validWriteReply(method string) json.RawMessage {
	return json.RawMessage(map[string]string{
		"begin_file_write": `{"write_id":"upload-1"}`, "write_file_chunk": `{"next_offset":4}`,
		"commit_file_write": `{"written":true}`, "abort_file_write": `{"aborted":true}`,
	}[method])
}

func TestFileWriteCancellationAndErrorsKeepCleanupBounded(t *testing.T) {
	failure := errors.New("disk full")
	for _, failedMethod := range []string{"begin_file_write", "write_file_chunk", "commit_file_write"} {
		for _, cause := range []error{failure, ErrDisconnected, resultUnknown{failure}, context.Canceled, context.DeadlineExceeded} {
			t.Run(failedMethod+"/"+cause.Error(), func(t *testing.T) {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				var methods []string
				err := writeLegacyFileChunks(ctx, daemonrpc.BeginFileWriteParams{Path: "a"}, []byte("test"), func(callCtx context.Context, method string, _ any) (json.RawMessage, error) {
					methods = append(methods, method)
					if method == failedMethod {
						if cause == context.Canceled || cause == context.DeadlineExceeded {
							cancel()
						}
						return nil, cause
					}
					if method == "abort_file_write" {
						deadline, ok := callCtx.Deadline()
						if callCtx.Err() != nil || !ok || time.Until(deadline) <= 0 || time.Until(deadline) > 5*time.Second {
							t.Error("cleanup did not use a fresh bounded context")
						}
					}
					return validWriteReply(method), nil
				})
				if !errors.Is(err, cause) {
					t.Fatalf("lost primary error: %v", err)
				}
				wantUnknown := errors.Is(cause, ErrResultUnknown) || (failedMethod == "commit_file_write" && (cause == context.Canceled || cause == context.DeadlineExceeded))
				if errors.Is(err, ErrResultUnknown) != wantUnknown {
					t.Fatalf("err=%v unknown=%v", err, wantUnknown)
				}
				wantAbort := failedMethod != "begin_file_write"
				if (methods[len(methods)-1] == "abort_file_write") != wantAbort {
					t.Fatalf("methods=%v", methods)
				}
				counts := map[string]int{}
				for _, method := range methods {
					counts[method]++
				}
				for method, count := range counts {
					if count != 1 {
						t.Errorf("retried %s %d times", method, count)
					}
				}
			})
		}
	}
	for _, reply := range []string{`{}`, `{"aborted":false}`, `{"aborted":`, `{"aborted":"true"}`} {
		err := writeLegacyFileChunks(context.Background(), daemonrpc.BeginFileWriteParams{}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
			if method == "write_file_chunk" {
				return nil, failure
			}
			if method == "abort_file_write" {
				return json.RawMessage(reply), nil
			}
			return validWriteReply(method), nil
		})
		if !errors.Is(err, failure) || !strings.Contains(err.Error(), "abort file write") {
			t.Fatalf("cleanup reply=%s err=%v", reply, err)
		}
	}
}

func TestFileWriteStopsBeforeNextMutationOnCancellation(t *testing.T) {
	for _, cancelAfter := range []string{"before-begin", "begin_file_write", "write_file_chunk"} {
		t.Run(cancelAfter, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if cancelAfter == "before-begin" {
				cancel()
			}
			var methods []string
			err := writeLegacyFileChunks(ctx, daemonrpc.BeginFileWriteParams{}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
				methods = append(methods, method)
				if method == cancelAfter {
					cancel()
				}
				return validWriteReply(method), nil
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("err=%v", err)
			}
			want := []string(nil)
			if cancelAfter != "before-begin" {
				want = []string{"begin_file_write"}
				if cancelAfter == "write_file_chunk" {
					want = append(want, "write_file_chunk")
				}
				want = append(want, "abort_file_write")
			}
			if !reflect.DeepEqual(methods, want) {
				t.Fatalf("methods=%v want=%v", methods, want)
			}
		})
	}
}

func TestSandboxWriteCommitEnvelopeUncertainty(t *testing.T) {
	ok, rejected := true, false
	for _, tc := range []struct {
		name    string
		frame   Frame
		unknown bool
	}{
		{"wrong-frame-type", Frame{Type: "invalid", OK: &ok, Result: json.RawMessage(`{"written":true}`)}, true},
		{"missing-ok", Frame{Type: "result", Result: json.RawMessage(`{"written":true}`)}, true},
		{"missing-written", Frame{Type: "result", OK: &ok, Result: json.RawMessage(`{}`)}, true},
		{"explicit-rejection", Frame{Type: "result", OK: &rejected, Error: "denied"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var methods []string
			binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
				method := request["method"].(string)
				methods = append(methods, method)
				frame := Frame{Type: "result", OK: &ok, Result: validWriteReply(method)}
				if method == "commit_file_write" {
					frame = tc.frame
				}
				frame.ID = request["id"].(string)
				return []Frame{frame}
			})
			client, err := DialBSSRuntime(context.Background(), binding)
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			err = writeRuntimeFixtureFile(context.Background(), client, daemonrpc.BeginFileWriteParams{Path: "note.txt"}, []byte("test"))
			if err == nil || errors.Is(err, ErrResultUnknown) != tc.unknown {
				t.Fatalf("err=%v unknown=%v", err, tc.unknown)
			}
			want := []string{"begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write"}
			if tc.name == "wrong-frame-type" || tc.name == "missing-ok" {
				want = want[:3]
			} // Invalid protobuf events close the stream; it cannot carry cleanup.
			if !reflect.DeepEqual(methods, want) {
				t.Fatalf("methods=%v", methods)
			}
		})
	}
}

func TestSandboxCommitCancellationAfterAdmissionIsUnknown(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	admitted, finishCommit := make(chan struct{}), make(chan struct{})
	committed := false
	var methods []string
	ok := true
	binding, _ := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
		method := request["method"].(string)
		methods = append(methods, method)
		if method == "commit_file_write" {
			close(admitted)
			<-finishCommit
			committed = true
			return nil
		}
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: validWriteReply(method)}}
	})
	client, err := DialBSSRuntime(context.Background(), binding)
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	done := make(chan error, 1)
	go func() {
		done <- writeRuntimeFixtureFile(ctx, client, daemonrpc.BeginFileWriteParams{Path: "note.txt"}, []byte("test"))
	}()
	select {
	case <-admitted:
	case <-time.After(5 * time.Second):
		close(finishCommit)
		t.Fatal("commit was never admitted")
	}
	cancel()
	close(finishCommit)
	select {
	case err = <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("canceled commit did not finish cleanup")
	}
	if !errors.Is(err, ErrResultUnknown) || !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled admitted commit must preserve uncertainty and cause: %v", err)
	}
	want := []string{"begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write"}
	if !committed || !reflect.DeepEqual(methods, want) {
		t.Fatalf("commit was retried or cleanup undid the write: committed=%v methods=%v", committed, methods)
	}
}

func writeRuntimeFixtureFile(ctx context.Context, client *Client, params daemonrpc.BeginFileWriteParams, data []byte) error {
	return writeFileChunks(ctx, params, data, func(ctx context.Context, method string, params any) (*bsspb.RuntimeResult, error) {
		return client.Call(ctx, newID(), method, params, nil)
	})
}
