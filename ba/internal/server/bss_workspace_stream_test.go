package server

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	bsspb "github.com/blade-hq/blade-agent/ba/internal/runner/bsspb"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

type workspaceStreamClient struct {
	bsspb.FileServiceClient
	size    int64
	statErr error
	openErr error
	receive func(context.Context) ([]byte, error)
	opened  context.Context
}

func (c *workspaceStreamClient) Stat(_ context.Context, _ *bsspb.StatRequest, _ ...grpc.CallOption) (*bsspb.StatResponse, error) {
	return &bsspb.StatResponse{Exists: true, SizeBytes: c.size, MtimeUnix: 1760000000}, c.statErr
}

func (c *workspaceStreamClient) ReadWorkspaceFile(ctx context.Context, _ *bsspb.ReadFileRequest, _ ...grpc.CallOption) (bsspb.FileService_ReadWorkspaceFileClient, error) {
	c.opened = ctx
	if c.openErr != nil {
		return nil, c.openErr
	}
	return &workspaceTestReadStream{ctx: ctx, receive: c.receive}, nil
}

type workspaceTestReadStream struct {
	bsspb.FileService_ReadWorkspaceFileClient
	ctx     context.Context
	receive func(context.Context) ([]byte, error)
}

func (s *workspaceTestReadStream) Recv() (*bsspb.ReadFileChunk, error) {
	data, err := s.receive(s.ctx)
	return &bsspb.ReadFileChunk{Data: data}, err
}

func workspaceStreamingHandler(c *workspaceStreamClient, preview bool) http.HandlerFunc {
	delegate := &bssWorkspaceFiles{lifecycle: &coldFileLifecycle{}, client: c, root: "/root/project"}
	return func(w http.ResponseWriter, r *http.Request) {
		serveDelegatedFile(w, r, delegate, strings.TrimPrefix(r.URL.Path, "/"), preview)
	}
}

type countingWorkspaceResponse struct {
	header http.Header
	status int
	size   int64
	write  func([]byte)
}

func (w *countingWorkspaceResponse) Header() http.Header  { return w.header }
func (w *countingWorkspaceResponse) WriteHeader(code int) { w.status = code }
func (w *countingWorkspaceResponse) Write(data []byte) (int, error) {
	w.write(data)
	w.size += int64(len(data))
	return len(data), nil
}

func TestBSSWorkspaceStreamsLargePPTX(t *testing.T) {
	const chunkSize = 256 << 10
	const fileSize = 48 << 20
	var received int64
	w := &countingWorkspaceResponse{header: make(http.Header)}
	w.write = func(data []byte) {
		if w.status != http.StatusOK || len(data) > chunkSize {
			t.Fatalf("write before 200 or larger than a chunk: status=%d bytes=%d", w.status, len(data))
		}
		for i, value := range data {
			if want := byte((w.size + int64(i)) / chunkSize); value != want {
				t.Fatalf("byte %d = %d, want %d", w.size+int64(i), value, want)
			}
		}
	}
	chunk := make([]byte, chunkSize)
	client := &workspaceStreamClient{size: fileSize, receive: func(context.Context) ([]byte, error) {
		if received == fileSize {
			return nil, io.EOF
		}
		if received-w.size > chunkSize {
			t.Fatalf("read ahead by %d bytes at byte %d", received-w.size, w.size)
		}
		for i := range chunk {
			chunk[i] = byte(received / chunkSize)
		}
		received += chunkSize
		return chunk, nil
	}}
	req := httptest.NewRequest(http.MethodGet, "/slides.pptx", nil)
	req.Header.Set("Range", "bytes=0-1023")
	workspaceStreamingHandler(client, false).ServeHTTP(w, req)
	const pptx = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	if w.status != http.StatusOK || w.size != fileSize || w.header.Get("Content-Length") != strconv.Itoa(fileSize) ||
		w.header.Get("Content-Type") != pptx || w.header.Get("Accept-Ranges") != "" || w.header.Get("Content-Range") != "" ||
		w.header.Get("Cache-Control") != "no-cache" || client.opened.Err() != context.Canceled {
		t.Fatalf("response status=%d bytes=%d headers=%v stream=%v", w.status, w.size, w.header, client.opened.Err())
	}
}

func TestBSSWorkspaceStreamingMIME(t *testing.T) {
	for _, tc := range []struct {
		name    string
		data    string
		preview bool
		mime    string
	}{
		{"empty", "", false, "text/plain; charset=utf-8"},
		{"text.md", "中文", false, "text/plain; charset=utf-8"},
		{"split", strings.Repeat("a", workspaceUTF8Sample-1) + "😀末尾", false, "text/plain; charset=utf-8"},
		{"truncated", "文本\xf0\x9f", false, "application/octet-stream"},
		{"binary", "prefix\xff", false, "application/octet-stream"},
		{"image.svg", "<svg/>", false, "image/svg+xml"},
		{"preview.html", "<html></html>", true, "text/html; charset=utf-8"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := strings.NewReader(tc.data)
			client := &workspaceStreamClient{size: int64(len(tc.data)), receive: func(context.Context) ([]byte, error) {
				// Break the crossing rune across RPC chunks too.
				var p [workspaceUTF8Sample]byte
				n, err := r.Read(p[:])
				return p[:n], err
			}}
			w := httptest.NewRecorder()
			workspaceStreamingHandler(client, tc.preview).ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/"+tc.name, nil))
			if w.Code != http.StatusOK || w.Body.String() != tc.data || w.Header().Get("Content-Type") != tc.mime ||
				w.Header().Get("Content-Length") != strconv.Itoa(len(tc.data)) {
				t.Fatalf("status=%d type=%q len=%d", w.Code, w.Header().Get("Content-Type"), w.Body.Len())
			}
		})
	}
}

func TestBSSWorkspaceHeadRoutesWithoutOpeningStream(t *testing.T) {
	for _, endpoint := range []string{"files", "serve"} {
		t.Run(endpoint, func(t *testing.T) {
			client := &workspaceStreamClient{size: 160 << 20}
			handler := workspaceStreamingHandler(client, endpoint == "serve")
			table := cloneRoutes(routes)
			for i := range table {
				if table[i].path == "/api/sessions/{session_id}/"+endpoint+"/{file_path...}" && table[i].methods[0] == http.MethodGet {
					table[i].handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
						r.URL.Path = "/" + r.PathValue("file_path")
						handler.ServeHTTP(w, r)
					})
				}
			}
			r := httptest.NewRequest(http.MethodHead, "/api/sessions/a/"+endpoint+"/slides.pptx", nil)
			h := goHandlerIn(table, r)
			if h == nil {
				t.Fatal("HEAD has no Go route")
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != http.StatusOK || w.Body.Len() != 0 || client.opened != nil ||
				w.Header().Get("Content-Length") != strconv.Itoa(160<<20) ||
				w.Header().Get("Last-Modified") != time.Unix(1760000000, 0).UTC().Format(http.TimeFormat) ||
				!strings.HasPrefix(w.Header().Get("Content-Type"), "application/vnd.") ||
				w.Header().Get("Cache-Control") != "no-cache" {
				t.Fatalf("HEAD status=%d bytes=%d headers=%v opened=%v", w.Code, w.Body.Len(), w.Header(), client.opened != nil)
			}
		})
	}
}

type failingWorkspaceLifecycle struct {
	bsspb.LifecycleServiceClient
	err error
}

func (l failingWorkspaceLifecycle) EnsureCreated(context.Context, *bsspb.EnsureRunningRequest, ...grpc.CallOption) (*bsspb.EnsureRunningResponse, error) {
	return nil, l.err
}

type workspaceStreamLogs struct {
	mu   sync.Mutex
	data bytes.Buffer
}

func (l *workspaceStreamLogs) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.data.Write(p)
}

func (l *workspaceStreamLogs) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.data.String()
}

func captureWorkspaceStreamLogs(t *testing.T) *workspaceStreamLogs {
	t.Helper()
	logs := &workspaceStreamLogs{}
	saved := log.Writer()
	log.SetOutput(logs)
	t.Cleanup(func() { log.SetOutput(saved) })
	return logs
}

func TestBSSWorkspaceStreamErrorsBeforeResponse(t *testing.T) {
	const secret = "/private/token=secret"
	for _, tc := range []struct {
		reason string
		code   codes.Code
		want   int
	}{
		{"bss_ensure_created", codes.Unavailable, http.StatusServiceUnavailable},
		{"bss_stat", codes.NotFound, http.StatusNotFound},
		{"bss_open_read_stream", codes.PermissionDenied, http.StatusForbidden},
		{"bss_receive_read_stream", codes.DeadlineExceeded, http.StatusGatewayTimeout},
		{"bss_receive_read_stream", codes.NotFound, http.StatusNotFound},
		{"bss_receive_read_stream", codes.PermissionDenied, http.StatusForbidden},
		{"bss_receive_read_stream", codes.Unavailable, http.StatusServiceUnavailable},
		{"file_size_mismatch", codes.Unknown, http.StatusInternalServerError},
	} {
		t.Run(tc.reason+"/"+tc.code.String(), func(t *testing.T) {
			output := captureWorkspaceStreamLogs(t)
			upstream := status.Error(tc.code, secret)
			var lifecycle bsspb.LifecycleServiceClient = &coldFileLifecycle{}
			client := &workspaceStreamClient{size: 1, receive: func(context.Context) ([]byte, error) { return nil, io.EOF }}
			switch tc.reason {
			case "bss_ensure_created":
				lifecycle = failingWorkspaceLifecycle{err: upstream}
			case "bss_stat":
				client.statErr = upstream
			case "bss_open_read_stream":
				client.openErr = upstream
			case "bss_receive_read_stream":
				client.receive = func(context.Context) ([]byte, error) { return nil, upstream }
			}
			delegate := &bssWorkspaceFiles{lifecycle: lifecycle, client: client, root: "/root/project"}
			w := httptest.NewRecorder()
			serveDelegatedFile(w, httptest.NewRequest(http.MethodGet, "/file.pdf", nil), delegate, "file.pdf", false)
			if w.Code != tc.want || w.Header().Get("Content-Type") != "application/json" ||
				!strings.Contains(w.Body.String(), "\"detail\"") || strings.Contains(w.Body.String(), secret) {
				t.Fatalf("status=%d response=%s", w.Code, w.Body)
			}
			if logs := output.String(); !strings.Contains(logs, "workspace_file_error") ||
				!strings.Contains(logs, "reason="+tc.reason) || !strings.Contains(logs, "rpc_code="+tc.code.String()) ||
				strings.Contains(logs, secret) {
				t.Fatalf("logs=%q", logs)
			}
			if client.opened != nil && client.opened.Err() != context.Canceled {
				t.Fatal("stream context survived a pre-response error")
			}
		})
	}
}

func TestBSSWorkspaceStreamAbortsIncompleteHTTPBody(t *testing.T) {
	const chunkSize = 16 << 10
	logs := captureWorkspaceStreamLogs(t)
	for _, tc := range []struct {
		name   string
		size   int64
		last   []byte
		err    error
		reason string
	}{
		{"RPC fails after delivering declared size", chunkSize, nil, status.Error(codes.Internal, "private details"), "bss_receive_read_stream"},
		{"short stream", chunkSize + 1, nil, io.EOF, "file_size_mismatch"},
		{"long stream", chunkSize, []byte("extra"), nil, "file_size_mismatch"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			closed := make(chan error, 1)
			calls := 0
			client := &workspaceStreamClient{size: tc.size, receive: func(context.Context) ([]byte, error) {
				calls++
				if calls == 1 {
					return make([]byte, chunkSize), nil
				}
				return tc.last, tc.err
			}}
			handler := workspaceStreamingHandler(client, false)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				defer func() { closed <- client.opened.Err() }()
				handler.ServeHTTP(w, r)
			}))
			defer srv.Close()
			resp, err := srv.Client().Get(srv.URL + "/file.pdf")
			if err != nil {
				t.Fatal(err)
			}
			defer resp.Body.Close()
			n, err := io.Copy(io.Discard, resp.Body)
			if resp.StatusCode != http.StatusOK || resp.ContentLength != tc.size || n == 0 || n >= tc.size ||
				!errors.Is(err, io.ErrUnexpectedEOF) {
				t.Fatalf("response=%d declared=%d received=%d err=%v", resp.StatusCode, resp.ContentLength, n, err)
			}
			if err := <-closed; err != context.Canceled {
				t.Fatalf("stream context err=%v", err)
			}
			if got := logs.String(); !strings.Contains(got, "reason="+tc.reason) || strings.Contains(got, "private details") {
				t.Fatalf("logs=%q", got)
			}
		})
	}
}

func TestBSSWorkspaceStreamClientDisconnectCancelsRecv(t *testing.T) {
	started := make(chan struct{})
	closed := make(chan error, 1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	calls := 0
	client := &workspaceStreamClient{size: 1 << 20, receive: func(streamCtx context.Context) ([]byte, error) {
		calls++
		if calls == 1 {
			return make([]byte, 16<<10), nil
		}
		close(started)
		select {
		case <-streamCtx.Done():
			closed <- streamCtx.Err()
			return nil, streamCtx.Err()
		case <-ctx.Done():
			return nil, fmt.Errorf("HTTP disconnect did not reach Recv: %w", ctx.Err())
		}
	}}
	srv := httptest.NewServer(workspaceStreamingHandler(client, false))
	defer srv.Close()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, srv.URL+"/file.pdf", nil)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("the stream did not advance past its first chunk")
	}
	_ = resp.Body.Close()
	select {
	case err := <-closed:
		if err != context.Canceled {
			t.Fatalf("stream context err=%v", err)
		}
	case <-ctx.Done():
		t.Fatal("closing the HTTP body did not cancel Recv")
	}
}
