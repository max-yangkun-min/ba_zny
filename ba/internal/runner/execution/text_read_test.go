package execution

import (
	"bytes"
	"context"
	"crypto/md5"
	"fmt"
	"github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"github.com/blade-hq/blade-agent/daemonrpc"
	"google.golang.org/grpc"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
)

func TestSandboxTextReadPagesBSSFile(t *testing.T) {
	text := "first\n第二行\r\nthird\n" + strings.Repeat("line\n", 90000)
	service := &fileServiceFixture{read: func(r *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
		if r.ContainerId != "prepared-container" || r.Path != "/work/big.csv" {
			t.Errorf("wrong file: %v", r)
		}
		data := []byte(text)
		for offset := 0; offset < len(data); offset += 4097 {
			if err := stream.Send(&bsspb.ReadFileChunk{Data: data[offset:min(offset+4097, len(data))]}); err != nil {
				return err
			}
		}
		return nil
	}}
	s := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	page, err := s.ReadText(context.Background(), "/work/big.csv", 2, 1)
	want, wantErr := daemonrpc.ReadTextPage(strings.NewReader(text), 2, 1)
	if err != nil || wantErr != nil || page != want || !strings.Contains(page.Content, "third") {
		t.Fatalf("page=%+v err=%v", page, err)
	}
}

func TestBSSTextPagingRetainsBoundedHeap(t *testing.T) {
	// Generate a 16 MiB file at the server; neither side needs a full fixture copy.
	chunk := bytes.Repeat([]byte("abc\n"), 16<<10)
	const chunks = 256
	digest := md5.New()
	for range chunks {
		digest.Write(chunk)
	}
	runtime.GC()
	var initial runtime.MemStats
	runtime.ReadMemStats(&initial)
	var peak atomic.Uint64
	service := &fileServiceFixture{read: func(_ *bsspb.ReadFileRequest, stream grpc.ServerStreamingServer[bsspb.ReadFileChunk]) error {
		for i := range chunks {
			if err := stream.Send(&bsspb.ReadFileChunk{Data: chunk}); err != nil {
				return err
			}
			if i%32 == 31 {
				runtime.GC()
				var m runtime.MemStats
				runtime.ReadMemStats(&m)
				if m.HeapAlloc > peak.Load() {
					peak.Store(m.HeapAlloc)
				}
			}
		}
		return nil
	}}
	env := testBSSEnvironment(t, func(server *grpc.Server) { bsspb.RegisterFileServiceServer(server, service) })
	page, err := env.ReadText(context.Background(), "/root/large.csv", 1000000, 1)
	if err != nil || page.TotalLines != chunks*len(chunk)/4 || page.Checksum != fmt.Sprintf("%x", digest.Sum(nil)) || page.Content != "1000001\tabc" {
		t.Fatalf("page=%+v error=%v", page, err)
	}
	growth := int64(peak.Load()) - int64(initial.HeapAlloc)
	if growth > 12<<20 {
		t.Fatalf("one-line page retained %d bytes for a 16 MiB file", growth)
	}
	t.Logf("16 MiB streamed source, one-line page, observed retained heap growth=%d bytes", growth)
}
