package execution

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

// Exercise exactly the staged protocol, without giving adapters a one-shot fallback.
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

func TestFileWriteBothAdaptersUseBoundedChunks(t *testing.T) {
	for _, runtime := range []string{"sandbox", "desktop"} {
		for _, size := range []int{0, 1, fileChunkBytes - 1, fileChunkBytes, fileChunkBytes + 1, 768<<10 - 1, 768 << 10, 768<<10 + 1, 800 << 10, 6<<20 - 1, 6 << 20, 6<<20 + 1, 21 << 20} {
			t.Run(fmt.Sprintf("%s/%d", runtime, size), func(t *testing.T) {
				recorder := &fileWriteRecorder{}
				maxRequest, maxReply := 0, 0
				var env Environment
				if runtime == "sandbox" {
					ok := true
					address := fakeDaemon(t, func(request map[string]any) []Frame {
						data, _ := json.Marshal(request)
						maxRequest = max(maxRequest, len(data))
						if request["token"] != "sandbox-secret" {
							t.Error("missing sandbox authentication")
						}
						raw := recorder.reply(t, request["method"].(string), request["params"].(map[string]any))
						frame := Frame{ID: request["id"].(string), Type: "result", OK: &ok, Result: raw}
						data, _ = json.Marshal(frame)
						maxReply = max(maxReply, len(data))
						return []Frame{frame}
					})
					client, err := Dial(context.Background(), address, "sandbox-secret")
					if err != nil {
						t.Fatal(err)
					}
					env = &sandbox{client: client}
				} else {
					server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
						data, _ := io.ReadAll(req.Body)
						maxRequest = max(maxRequest, len(data))
						var request map[string]any
						if err := json.Unmarshal(data, &request); err != nil {
							t.Error(err)
						}
						if request["session_id"] != "session-1" || request["user_id"] != "alice" {
							t.Errorf("wrong bridge scope: %v", request)
						}
						raw := recorder.reply(t, request["method"].(string), request["params"].(map[string]any))
						data = []byte(fmt.Sprintf(`{"result":{"ok":true,"result":%s}}`, raw))
						maxReply = max(maxReply, len(data))
						w.Header().Set("Content-Type", "application/json")
						_, _ = w.Write(data)
					}))
					defer server.Close()
					api, err := serverapi.New(server.URL, make([]byte, 32))
					if err != nil {
						t.Fatal(err)
					}
					env = &desktop{api: api, lookup: serverapi.Lookup{SessionID: "session-1", UserID: "alice"}}
				}
				defer env.Close()
				// Arbitrary bytes, including UTF-8 and CRLF split at chunk boundaries.
				pattern := []byte{0xff, '\r', '\n', 0xe2, 0x82, 0xac, 'a'}
				content := bytes.Repeat(pattern, (size+len(pattern)-1)/len(pattern))[:size]
				ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
				defer cancel()
				if err := env.WriteFile(ctx, "/workspace/报告.txt", content); err != nil {
					t.Fatal(err)
				}
				if !bytes.Equal(recorder.content, content) || recorder.params["path"] != "/workspace/报告.txt" || recorder.params["agent_access"] != true {
					t.Fatal("staged write changed content, path or access")
				}
				if len(recorder.methods) != 2+(size+fileChunkBytes-1)/fileChunkBytes || recorder.methods[0] != "begin_file_write" || recorder.methods[len(recorder.methods)-1] != "commit_file_write" {
					t.Fatalf("wrong sequence: %v", recorder.methods)
				}
				if maxRequest >= 1<<20 || maxReply >= 1024 {
					t.Fatalf("unbounded transport: request=%d reply=%d", maxRequest, maxReply)
				}
			})
		}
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
			err := writeFileChunks(context.Background(), daemonrpc.BeginFileWriteParams{Path: "a"}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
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
				err := writeFileChunks(ctx, daemonrpc.BeginFileWriteParams{Path: "a"}, []byte("test"), func(callCtx context.Context, method string, _ any) (json.RawMessage, error) {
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
		err := writeFileChunks(context.Background(), daemonrpc.BeginFileWriteParams{}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
			if method == "write_file_chunk" {
				return nil, failure
			}
			if method == "abort_file_write" {
				return json.RawMessage(reply), nil
			}
			return validWriteReply(method), nil
		})
		if !errors.Is(err, failure) || !strings.Contains(err.Error(), "invalid abort") {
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
			err := writeFileChunks(ctx, daemonrpc.BeginFileWriteParams{}, []byte("test"), func(_ context.Context, method string, _ any) (json.RawMessage, error) {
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

func TestDesktopWriteCommitEnvelopeUncertainty(t *testing.T) {
	for _, tc := range []struct {
		name, envelope string
		unknown        bool
	}{
		{"malformed-http-json", `{"result":`, true},
		{"wrong-reply-type", `{"result":"invalid"}`, true},
		{"null-reply", `{"result":null}`, true},
		{"missing-ok", `{"result":{"result":{"written":true}}}`, true},
		{"null-ok", `{"result":{"ok":null,"result":{"written":true}}}`, true},
		{"wrong-ok-type", `{"result":{"ok":"true","result":{"written":true}}}`, true},
		{"missing-written", `{"result":{"ok":true,"result":{}}}`, true},
		{"explicit-rejection", `{"result":{"ok":false,"error":"denied"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var methods []string
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				var request struct {
					Method string `json:"method"`
				}
				if err := json.NewDecoder(req.Body).Decode(&request); err != nil {
					t.Error(err)
				}
				methods = append(methods, request.Method)
				w.Header().Set("Content-Type", "application/json")
				if request.Method == "commit_file_write" {
					_, _ = io.WriteString(w, tc.envelope)
					return
				}
				_, _ = fmt.Fprintf(w, `{"result":{"ok":true,"result":%s}}`, validWriteReply(request.Method))
			}))
			defer server.Close()
			api, err := serverapi.New(server.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			d := &desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
			err = d.WriteFile(context.Background(), "note.txt", []byte("test"))
			if err == nil || errors.Is(err, ErrResultUnknown) != tc.unknown {
				t.Fatalf("err=%v unknown=%v", err, tc.unknown)
			}
			want := []string{"begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write"}
			if !reflect.DeepEqual(methods, want) {
				t.Fatalf("methods=%v", methods)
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
			address := fakeDaemon(t, func(request map[string]any) []Frame {
				method := request["method"].(string)
				methods = append(methods, method)
				frame := Frame{Type: "result", OK: &ok, Result: validWriteReply(method)}
				if method == "commit_file_write" {
					frame = tc.frame
				}
				frame.ID = request["id"].(string)
				return []Frame{frame}
			})
			client, err := Dial(context.Background(), address, "sandbox-secret")
			if err != nil {
				t.Fatal(err)
			}
			defer client.Close()
			s := &sandbox{client: client}
			err = s.WriteFile(context.Background(), "note.txt", []byte("test"))
			if err == nil || errors.Is(err, ErrResultUnknown) != tc.unknown {
				t.Fatalf("err=%v unknown=%v", err, tc.unknown)
			}
			want := []string{"begin_file_write", "write_file_chunk", "commit_file_write", "abort_file_write"}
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
	address := fakeDaemon(t, func(request map[string]any) []Frame {
		method := request["method"].(string)
		methods = append(methods, method)
		if method == "commit_file_write" {
			close(admitted)
			<-finishCommit
			// Model local I/O finishing after the caller stopped waiting.
			committed = true
			return nil
		}
		return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: validWriteReply(method)}}
	})
	client, err := Dial(context.Background(), address, "sandbox-secret")
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	done := make(chan error, 1)
	go func() { done <- (&sandbox{client: client}).WriteFile(ctx, "note.txt", []byte("test")) }()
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
