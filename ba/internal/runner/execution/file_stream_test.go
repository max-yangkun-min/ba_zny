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
	"os"

	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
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
			stream, err := openTestFileStream(context.Background(), "/tmp/file.pdf", func(context.Context, daemonrpc.FileChunkParams) (json.RawMessage, error) { return raw, nil })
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
			stream, err := openTestFileStream(context.Background(), "/tmp/file.pdf", func(_ context.Context, p daemonrpc.FileChunkParams) (json.RawMessage, error) {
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
			stream, err := openTestFileStream(ctx, "/tmp/file.pdf", func(ctx context.Context, p daemonrpc.FileChunkParams) (json.RawMessage, error) {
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

func openTestFileStream(ctx context.Context, path string, call func(context.Context, daemonrpc.FileChunkParams) (json.RawMessage, error)) (*FileStream, error) {
	return openFileStream(ctx, path, func(ctx context.Context, p daemonrpc.FileChunkParams) (*bsspb.RuntimeReadChunkResult, error) {
		raw, err := call(ctx, p)
		if err != nil {
			return nil, err
		}
		result, err := fixtureResult("read_file_chunk", raw)
		return result.GetReadFileChunk(), err
	}, nil)
}

func TestBSSFileStreamUsesBoundRuntimeWithoutSpooling(t *testing.T) {
	data := bytes.Repeat([]byte("binary PDF\x00"), 60000)
	for _, mode := range []string{"unchanged", "same-size replacement", "changed stamp", "partial close", "large source", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			t.Setenv("TMPDIR", t.TempDir())
			binding, service := fakeRuntimeBinding(t, func(request map[string]any) []Frame {
				if request["method"] != daemonrpc.MethodReadFileChunk {
					t.Errorf("unexpected method: %v", request["method"])
				}
				params := request["params"].(map[string]any)
				if params["path"] != "/tmp/file.pdf" || params["agent_access"] != true {
					t.Errorf("unexpected file identity: %v", params)
				}
				offset := int64(params["offset"].(float64))
				result := chunkResponse(data, offset)
				if mode == "large source" {
					result["total_size"] = int64(1 << 40)
				}
				if offset > 0 {
					if params["total_size"] != float64(len(data)) || params["modified_ns"] != "1234567890123456789" {
						t.Errorf("lost source version: %v", params)
					}
					switch mode {
					case "same-size replacement":
						result["content_base64"] = base64.StdEncoding.EncodeToString(bytes.Repeat([]byte("x"), min(fileChunkBytes, len(data)-int(offset))))
					case "changed stamp":
						result["modified_ns"] = "changed"
					}
				}
				raw, _ := json.Marshal(result)
				ok := true
				return []Frame{{ID: request["id"].(string), Type: "result", OK: &ok, Result: raw}}
			})
			environment := newSandboxServiceEnvironment(serverapi.SandboxServiceSpec{})
			environment.prepare = func(context.Context) (serverapi.PreparedSandbox, error) {
				return serverapi.PreparedSandbox{ContainerID: binding.Open.ContainerId, Spec: serverapi.SandboxServiceSpec{UserID: binding.Open.UserId}, Route: binding.Route}, nil
			}
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			stream, err := environment.ReadFileStream(ctx, "/tmp/file.pdf")
			if err != nil {
				t.Fatal(err)
			}
			defer stream.Close()
			size := int64(len(data))
			if mode == "large source" {
				size = 1 << 40
			}
			if service.calls.Load() != 1 || stream.Size != size || stream.SHA256 != fileDigest(data) {
				t.Fatal("open eagerly copied the source or lost its identity")
			}
			switch mode {
			case "partial close", "large source":
				_, err = stream.Read(make([]byte, 17))
				if err != nil {
					t.Fatal(err)
				}
			case "cancel":
				cancel()
				if _, err = stream.Read(make([]byte, 1)); !errors.Is(err, context.Canceled) {
					t.Fatalf("canceled read: %v", err)
				}
			default:
				got, err := io.ReadAll(stream)
				if mode == "unchanged" {
					if err != nil || !bytes.Equal(got, data) {
						t.Fatalf("BSS bytes differ: %v", err)
					}
				} else if err == nil {
					t.Fatal("accepted a mutated source")
				}
			}
			if err = stream.Close(); err != nil {
				t.Fatal(err)
			}
			deadline := time.Now().Add(3 * time.Second)
			for service.active.Load() != 0 && time.Now().Before(deadline) {
				time.Sleep(time.Millisecond)
			}
			if service.active.Load() != 0 {
				t.Fatal("BSS runtime was not released")
			}
			entries, err := os.ReadDir(os.Getenv("TMPDIR"))
			if err != nil || len(entries) != 0 {
				t.Fatalf("read materialized a local snapshot: %d, %v", len(entries), err)
			}
		})
	}
}
