package tools

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/runner/execution"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type pdfErrorReader struct{ err error }

func (r pdfErrorReader) Read([]byte) (int, error) { return 0, r.err }

type pdfDisconnectedEnvironment struct {
	fakeEnvironment
	openErr, readErr error
}

func (e *pdfDisconnectedEnvironment) ReadFileStream(context.Context, string) (*execution.FileStream, error) {
	if e.openErr != nil {
		return nil, e.openErr
	}
	data := bytes.Repeat([]byte("x"), 512<<10)
	digest := sha256.Sum256(data)
	var body io.Reader = bytes.NewReader(data)
	if e.readErr != nil {
		body = io.MultiReader(bytes.NewReader(data[:256<<10]), pdfErrorReader{e.readErr})
	}
	return &execution.FileStream{ReadCloser: io.NopCloser(body), Size: int64(len(data)), SHA256: hex.EncodeToString(digest[:])}, nil
}
func TestPDFStreamingErrorClassification(t *testing.T) {
	for _, tc := range []struct {
		name             string
		openErr, readErr error
		status           int
		interrupted      bool
		output           string
	}{
		{name: "first chunk disconnect", openErr: execution.ErrDisconnected, interrupted: true},
		{name: "later chunk disconnect", readErr: execution.ErrDisconnected, interrupted: true},
		{name: "later chunk stop unconfirmed", readErr: execution.ErrStopUnconfirmed, interrupted: true},
		{name: "ordinary read failure", readErr: errors.New("file changed during read"), output: "file changed during read"},
		{name: "HTTP conversion failure", status: 503, output: "HTTP 503"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if _, err := io.Copy(io.Discard, r.Body); err != nil {
					return
				}
				if tc.status != 0 {
					http.Error(w, "conversion unavailable", tc.status)
					return
				}
				io.WriteString(w, `{"content":"text","metadata":{}}`)
			}))
			defer server.Close()
			api, err := serverapi.New(server.URL, make([]byte, 32))
			if err != nil {
				t.Fatal(err)
			}
			d := &Dispatcher{execution: &pdfDisconnectedEnvironment{openErr: tc.openErr, readErr: tc.readErr}, api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, spec: serverapi.RunSpec{CWD: "/work"}}
			result := d.read(context.Background(), "read-pdf", map[string]any{"path": "/work/document.pdf", "pages": "1"})
			if result.Interrupted != tc.interrupted {
				t.Fatalf("want Interrupted=%v, got %+v", tc.interrupted, result)
			}
			if !tc.interrupted && (!result.IsError || !strings.HasPrefix(result.Output, "PDF 转换不可用：") || !strings.Contains(result.Output, tc.output)) {
				t.Fatalf("ordinary failure changed: %+v", result)
			}
		})
	}
}
