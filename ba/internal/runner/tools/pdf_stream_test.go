package tools

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type pdfInput struct {
	remaining int64
	closed    atomic.Bool
}

func (r *pdfInput) Read(p []byte) (int, error) {
	if r.remaining == 0 {
		return 0, io.EOF
	}
	n := min(int64(len(p)), r.remaining)
	for i := int64(0); i < n; i++ {
		p[i] = 'x'
	}
	r.remaining -= n
	return int(n), nil
}
func (r *pdfInput) Close() error { r.closed.Store(true); return nil }

type pdfEnvironment struct {
	fakeEnvironment
	input    *pdfInput
	size     int64
	checksum string
}

func (*pdfEnvironment) ReadFile(context.Context, string, int) ([]byte, error) {
	return nil, errors.New("PDF must not use whole-file read")
}
func (e *pdfEnvironment) ReadFileStream(_ context.Context, path string) (*execution.FileStream, error) {
	e.path = path
	return &execution.FileStream{ReadCloser: e.input, Size: e.size, SHA256: e.checksum}, nil
}
func TestPDFDispatchStreamsOriginalInputAndKeepsNativePaths(t *testing.T) {
	const size = 27 << 20
	digest := sha256.New()
	io.Copy(digest, &pdfInput{remaining: size})
	checksum := hex.EncodeToString(digest.Sum(nil))
	for _, tc := range []struct{ name, cwd, path string }{
		{"sandbox", "/work", "/tmp/大扫描.pdf"},
		{"daemon", `C:\Users\alice\work`, `C:\Users\alice\work\大扫描.pdf`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var received atomic.Bool
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/internal/runner/convert-rich-file" || r.ContentLength != size || r.Header.Get("X-Runner-Content-SHA256") != checksum || r.Header.Get("X-Runner-Pages") != "3,1,3" || r.Header.Get("X-Runner-Image-Preview") != "true" || r.Header.Get("Authorization") == "" {
					t.Errorf("invalid PDF request: %s %+v", r.URL.Path, r.Header)
				}
				got := sha256.New()
				n, err := io.Copy(got, r.Body)
				if err != nil || n != size || hex.EncodeToString(got.Sum(nil)) != checksum {
					t.Errorf("body was altered/truncated: n=%d err=%v", n, err)
				}
				received.Store(true)
				io.WriteString(w, `{"content":"--- Page 3 / 4 ---\n\n--- Page 1 / 4 ---\n\n--- Page 3 / 4 ---","metadata":{"parser":"light","document_kind":"pdf"},"extra_content":[{"type":"image_url","image_url":{"url":"data:image/jpeg;base64,eA=="}}],"total_pages":4,"preview_pages":1}`)
			}))
			defer server.Close()
			api, err := serverapi.New(server.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			env := &pdfEnvironment{input: &pdfInput{remaining: size}, size: size, checksum: checksum}
			spec := serverapi.RunSpec{RuntimeType: tc.name, CWD: tc.cwd, Provider: serverapi.Provider{SupportsVision: true}}
			if tc.name == "daemon" {
				spec.PathNamespace = "native"
			}
			d := &Dispatcher{execution: env, spec: spec, api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}}
			result := d.read(context.Background(), "pdf", map[string]any{"path": tc.path, "pages": "3,1,3"})
			if result.IsError || result.Interrupted || !received.Load() || !env.input.closed.Load() || env.path != tc.path || len(result.ExtraContent) != 1 || result.Metadata["total_pages"] != 4 || !strings.Contains(result.Output, "共 4 页") {
				t.Fatalf("PDF read changed: %+v path=%s closed=%v", result, env.path, env.input.closed.Load())
			}
		})
	}
}
