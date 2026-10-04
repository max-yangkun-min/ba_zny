package execution

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"

	"github.com/blade-hq/blade-agent/daemonrpc"
)

func fileDigest(data []byte) string { sum := sha256.Sum256(data); return hex.EncodeToString(sum[:]) }
func chunkResponse(data []byte, offset int64) map[string]any {
	end := min(offset+fileChunkBytes, int64(len(data)))
	result := map[string]any{"offset": offset, "total_size": len(data), "modified_ns": "1234567890123456789", "content_base64": base64.StdEncoding.EncodeToString(data[offset:end])}
	if offset == 0 {
		result["sha256"] = fileDigest(data)
	}
	return result
}
func TestFileStreamRejectsInvalidFirstChunk(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(map[string]any)
	}{
		{"missing offset", func(r map[string]any) { delete(r, "offset") }},
		{"wrong offset", func(r map[string]any) { r["offset"] = 1 }},
		{"missing size", func(r map[string]any) { delete(r, "total_size") }},
		{"negative size", func(r map[string]any) { r["total_size"] = -1 }},
		{"missing bytes", func(r map[string]any) { delete(r, "content_base64") }},
		{"missing stamp", func(r map[string]any) { delete(r, "modified_ns") }},
		{"missing checksum", func(r map[string]any) { delete(r, "sha256") }},
		{"invalid checksum", func(r map[string]any) { r["sha256"] = "not a checksum" }},
		{"wrong checksum", func(r map[string]any) { r["sha256"] = strings.Repeat("0", 64) }},
		{"truncated bytes", func(r map[string]any) { r["content_base64"] = "YQ==" }},
		{"bad base64", func(r map[string]any) { r["content_base64"] = "!@#$" }},
		{"oversized bytes", func(r map[string]any) {
			r["content_base64"] = strings.Repeat("A", base64.StdEncoding.EncodedLen(fileChunkBytes)+4)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			response := chunkResponse([]byte("pdf"), 0)
			tc.change(response)
			raw, _ := json.Marshal(response)
			stream, err := openFileStream(context.Background(), "/tmp/file.pdf", func(context.Context, daemonrpc.FileChunkParams) (json.RawMessage, error) { return raw, nil })
			if err == nil {
				stream.Close()
				t.Fatal("invalid chunk accepted")
			}
		})
	}
}
func TestFileStreamExactBytesAndMidReadFailures(t *testing.T) {
	data := bytes.Repeat([]byte("binary PDF\x00"), 60000)
	for _, mode := range []string{"unchanged", "same-size replacement", "wrong offset", "changed size", "changed stamp", "short read", "disconnected"} {
		t.Run(mode, func(t *testing.T) {
			calls := 0
			stream, err := openFileStream(context.Background(), "/tmp/file.pdf", func(_ context.Context, p daemonrpc.FileChunkParams) (json.RawMessage, error) {
				offset := *p.Offset
				calls++
				if !p.AgentAccess || p.Length != fileChunkBytes {
					t.Errorf("invalid call: %+v", p)
				}
				if offset > 0 && (*p.TotalSize != int64(len(data)) || p.ModifiedNS != "1234567890123456789") {
					t.Errorf("missing source identity: %+v", p)
				}
				r := chunkResponse(data, offset)
				if offset > 0 {
					switch mode {
					case "same-size replacement":
						changed := bytes.Repeat([]byte("x"), min(fileChunkBytes, len(data)-int(offset)))
						r["content_base64"] = base64.StdEncoding.EncodeToString(changed)
					case "wrong offset":
						r["offset"] = 0
					case "changed size":
						r["total_size"] = len(data) + 1
					case "changed stamp":
						r["modified_ns"] = "new"
					case "short read":
						r["content_base64"] = ""
					case "disconnected":
						return nil, ErrDisconnected
					}
				}
				return json.Marshal(r)
			})
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			if calls != 1 {
				t.Fatal("opening eagerly fetched whole file")
			}
			got, err := io.ReadAll(stream)
			if mode == "unchanged" {
				if err != nil || !bytes.Equal(got, data) || stream.SHA256 != fileDigest(data) {
					t.Fatalf("copy differs: %v", err)
				}
			} else if err == nil {
				t.Fatal("changed/truncated source accepted")
			}
		})
	}
}
func TestFileStreamCancellationStopsPendingRead(t *testing.T) {
	for _, closeStream := range []bool{false, true} {
		t.Run(map[bool]string{false: "parent cancel", true: "close"}[closeStream], func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			data := bytes.Repeat([]byte("x"), fileChunkBytes+1)
			entered := make(chan struct{})
			var calls atomic.Int32
			stream, err := openFileStream(ctx, "/tmp/file.pdf", func(ctx context.Context, p daemonrpc.FileChunkParams) (json.RawMessage, error) {
				calls.Add(1)
				offset := *p.Offset
				if offset > 0 {
					close(entered)
					<-ctx.Done()
					return nil, ctx.Err()
				}
				return json.Marshal(chunkResponse(data, offset))
			})
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			done := make(chan error, 1)
			go func() { _, err := io.Copy(io.Discard, stream); done <- err }()
			<-entered
			if closeStream {
				stream.Close()
			} else {
				cancel()
			}
			if err := <-done; !errors.Is(err, context.Canceled) {
				t.Fatalf("cancel=%v", err)
			}
			if _, err := stream.Read(make([]byte, 1)); !errors.Is(err, context.Canceled) || calls.Load() != 2 {
				t.Fatalf("read after cancellation: %v calls=%d", err, calls.Load())
			}
		})
	}
}
func TestFileStreamAdaptersUseExistingBoundedRPC(t *testing.T) {
	data := bytes.Repeat([]byte("pdf"), 100000)
	for _, adapter := range []string{"sandbox", "desktop", "old desktop"} {
		t.Run(adapter, func(t *testing.T) {
			var calls atomic.Int32
			check := func(method any, p map[string]any) json.RawMessage {
				calls.Add(1)
				if method != "read_file_chunk" || p["path"] != `C:\Users\alice\file.pdf` || p["agent_access"] != true || p["length"] != float64(fileChunkBytes) {
					t.Errorf("wrong call: %v %+v", method, p)
				}
				raw, _ := json.Marshal(chunkResponse(data, int64(p["offset"].(float64))))
				return raw
			}
			var stream *FileStream
			var err error
			if adapter == "sandbox" {
				ok := true
				address := fakeDaemon(t, func(req map[string]any) []Frame {
					return []Frame{{ID: req["id"].(string), Type: "result", OK: &ok, Result: check(req["method"], req["params"].(map[string]any))}}
				})
				client, e := Dial(context.Background(), address, "sandbox-secret")
				if e != nil {
					t.Fatal(e)
				}
				defer client.Close()
				stream, err = (&sandbox{client: client}).ReadFileStream(context.Background(), `C:\Users\alice\file.pdf`)
			} else {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					var req map[string]any
					if json.NewDecoder(r.Body).Decode(&req) != nil {
						t.Error("bad request")
						return
					}
					if req["session_id"] != "s1" || req["user_id"] != "alice" {
						t.Error("missing ownership")
					}
					raw := check(req["method"], req["params"].(map[string]any))
					if adapter == "old desktop" {
						io.WriteString(w, `{"result":{"ok":false,"error":"unknown method: read_file_chunk","code":"unknown_method"}}`)
					} else {
						io.WriteString(w, `{"result":{"ok":true,"result":`+string(raw)+`}}`)
					}
				}))
				defer server.Close()
				api, e := serverapi.New(server.URL, make([]byte, 32))
				if e != nil {
					t.Fatal(e)
				}
				stream, err = (&desktop{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}).ReadFileStream(context.Background(), `C:\Users\alice\file.pdf`)
			}
			if adapter == "old desktop" {
				if err == nil || calls.Load() != 1 || !strings.Contains(err.Error(), "unknown method") {
					t.Fatalf("unexpected fallback: %v calls=%d", err, calls.Load())
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			got, err := io.ReadAll(stream)
			if err != nil || !bytes.Equal(got, data) || calls.Load() != 2 {
				t.Fatalf("copy err=%v calls=%d", err, calls.Load())
			}
		})
	}
}
