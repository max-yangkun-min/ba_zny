package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

type indexedUploadDelegate struct {
	DaemonMutationDelegate
}

func (indexedUploadDelegate) Upload(_ context.Context, _ string, files []DaemonUpload) (DaemonUploadResult, error) {
	if len(files) != 1 {
		return DaemonUploadResult{}, errors.New("expected one file")
	}
	return DaemonUploadResult{Uploaded: []string{"report_1.txt"}}, nil
}

func TestDaemonUploadResultsKeepIndexesForDuplicateNames(t *testing.T) {
	filePath := filepath.Join(t.TempDir(), "report.txt")
	if err := os.WriteFile(filePath, []byte("valid"), 0600); err != nil {
		t.Fatal(err)
	}
	files := []*uploadPart{
		{Filename: "report.txt", Oversized: true},
		{Filename: "report.txt", Size: 5, Path: filePath},
	}
	recorder := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodPost, "/upload", nil)
	(&WorkspaceWriteHandlers{}).uploadToDaemon(recorder, request, indexedUploadDelegate{}, ".", files, nil)

	var body struct {
		Results []uploadFileResult `json:"results"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusRequestEntityTooLarge || len(body.Results) != 2 {
		t.Fatalf("status=%d results=%v", recorder.Code, body.Results)
	}
	if body.Results[0].Index != 0 || body.Results[0].Error != "too_large" || body.Results[1].Index != 1 || body.Results[1].Path != "report_1.txt" {
		t.Fatalf("indexed results = %v", body.Results)
	}
}

func TestReadUploadMultipartStreamsFilesAndAcceptsTrailingPaths(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, file := range []struct {
		name string
		data string
	}{
		{name: "one.txt", data: "one"},
		{name: "two.txt", data: "two"},
	} {
		part, err := writer.CreateFormFile("files", file.name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, file.data); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.WriteField("paths", `["nested/one.txt","nested/two.txt"]`); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/upload", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	parts, paths, provided, err := readUploadMultipart(request, 16)
	if err != nil {
		t.Fatal(err)
	}
	if !provided || len(parts) != 2 || len(paths) != 2 {
		t.Fatalf("parts=%d paths=%v provided=%v", len(parts), paths, provided)
	}
	for index, want := range []string{"one", "two"} {
		file, err := parts[index].Open()
		if err != nil {
			t.Fatal(err)
		}
		got, readErr := io.ReadAll(file)
		_ = file.Close()
		if readErr != nil || string(got) != want {
			t.Fatalf("part %d content=%q err=%v", index, got, readErr)
		}
	}
	spoolPath := parts[0].Path
	for _, part := range parts {
		part.closeAndRemove()
	}
	if _, err := os.Stat(spoolPath); !os.IsNotExist(err) {
		t.Fatalf("request spool remains at %q: %v", spoolPath, err)
	}
}

func TestReadUploadMultipartBoundsOversizedPart(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	part, err := writer.CreateFormFile("files", "large.bin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(bytes.Repeat([]byte{'x'}, 10)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/upload", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	tempRoot := t.TempDir()
	parts, _, _, err := readUploadMultipartWithLimitsInDir(request, 4, 10, 100, tempRoot)
	if !errors.Is(err, errUploadFileTooLarge) {
		t.Fatalf("oversized part err=%v, want errUploadFileTooLarge", err)
	}
	if parts != nil {
		t.Fatalf("oversized part returned spooled parts: %+v", parts)
	}
	if entries, readErr := os.ReadDir(tempRoot); readErr != nil || len(entries) != 0 {
		t.Fatalf("oversized part left spool entries=%v err=%v", entries, readErr)
	}
}

type blockingUploadBody struct {
	mu          sync.Mutex
	prefix      []byte
	blockedRead chan struct{}
	closed      chan struct{}
	closeOnce   sync.Once
}

func (b *blockingUploadBody) Read(p []byte) (int, error) {
	b.mu.Lock()
	if len(b.prefix) != 0 {
		n := copy(p, b.prefix)
		b.prefix = b.prefix[n:]
		b.mu.Unlock()
		return n, nil
	}
	b.mu.Unlock()
	b.closeOnceRead()
	<-b.closed
	return 0, io.ErrClosedPipe
}

func (b *blockingUploadBody) closeOnceRead() {
	select {
	case <-b.blockedRead:
	default:
		close(b.blockedRead)
	}
}

func (b *blockingUploadBody) Close() error {
	b.closeOnce.Do(func() {
		close(b.closed)
	})
	return nil
}

func TestReadUploadMultipartStopsReadingAfterFileLimit(t *testing.T) {
	var encoded bytes.Buffer
	writer := multipart.NewWriter(&encoded)
	part, err := writer.CreateFormFile("files", "large.bin")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(bytes.Repeat([]byte{'x'}, 10)); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	headerEnd := bytes.Index(encoded.Bytes(), []byte("\r\n\r\n"))
	if headerEnd < 0 {
		t.Fatal("multipart header terminator not found")
	}
	const maxPerFile = int64(4)
	prefixEnd := headerEnd + len("\r\n\r\n") + int(maxPerFile) + 1
	body := &blockingUploadBody{
		prefix:      append([]byte(nil), encoded.Bytes()[:prefixEnd]...),
		blockedRead: make(chan struct{}),
		closed:      make(chan struct{}),
	}
	request := httptest.NewRequest(http.MethodPost, "/upload", body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	tempRoot := t.TempDir()
	result := make(chan error, 1)
	go func() {
		_, _, _, readErr := readUploadMultipartWithLimitsInDir(request, maxPerFile, 10, 100, tempRoot)
		result <- readErr
	}()
	select {
	case readErr := <-result:
		if !errors.Is(readErr, errUploadFileTooLarge) {
			t.Fatalf("oversized body err=%v, want errUploadFileTooLarge", readErr)
		}
	case <-time.After(time.Second):
		t.Fatal("multipart parser kept reading after the file limit was known")
	}
	select {
	case <-body.closed:
	default:
		t.Fatal("oversized multipart request body was not closed")
	}
	select {
	case <-body.blockedRead:
		t.Fatal("multipart parser performed a body read after the bounded prefix")
	default:
	}
	if entries, readErr := os.ReadDir(tempRoot); readErr != nil || len(entries) != 0 {
		t.Fatalf("oversized body left spool entries=%v err=%v", entries, readErr)
	}
}

func TestReadUploadMultipartCountsRawQuotedPrintableBytes(t *testing.T) {
	boundary := "raw-limit-boundary"
	body := strings.NewReader(
		"--" + boundary + "\r\n" +
			"Content-Disposition: form-data; name=files; filename=file.txt\r\n" +
			"Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
			"=" + strings.Repeat("\r\n", 8) + "\r\n" +
			"--" + boundary + "--\r\n",
	)
	request := httptest.NewRequest(http.MethodPost, "/upload", body)
	request.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	_, _, _, err := readUploadMultipartWithLimitsInDir(request, 4, 10, 100, t.TempDir())
	if !errors.Is(err, errUploadFileTooLarge) {
		t.Fatalf("raw quoted-printable body err=%v, want errUploadFileTooLarge", err)
	}
}

func TestReadUploadMultipartDecodesQuotedPrintableBodies(t *testing.T) {
	boundary := "quoted-printable-boundary"
	body := strings.NewReader(
		"--" + boundary + "\r\n" +
			"Content-Disposition: form-data; name=files; filename=file.txt\r\n" +
			"Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
			"hello=20world=21\r\n" +
			"--" + boundary + "\r\n" +
			"Content-Disposition: form-data; name=paths\r\n" +
			"Content-Transfer-Encoding: quoted-printable\r\n\r\n" +
			"=5B=22nested/file.txt=22=5D\r\n" +
			"--" + boundary + "--\r\n",
	)
	request := httptest.NewRequest(http.MethodPost, "/upload", body)
	request.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	parts, paths, provided, err := readUploadMultipartWithLimitsInDir(request, 64, 10, 100, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if !provided || len(parts) != 1 || len(paths) != 1 || paths[0] != "nested/file.txt" {
		t.Fatalf("parts=%d paths=%v provided=%v", len(parts), paths, provided)
	}
	file, err := parts[0].Open()
	if err != nil {
		t.Fatal(err)
	}
	got, readErr := io.ReadAll(file)
	_ = file.Close()
	for _, part := range parts {
		part.closeAndRemove()
	}
	if readErr != nil || string(got) != "hello world!" {
		t.Fatalf("decoded file=%q err=%v", got, readErr)
	}
}

func TestReadUploadMultipartRejectsOversizedUnknownField(t *testing.T) {
	boundary := "unknown-limit-boundary"
	large := strings.Repeat("x", maxUploadMultipartField+1)
	body := strings.NewReader(
		"--" + boundary + "\r\n" +
			"Content-Disposition: form-data; name=unexpected\r\n\r\n" +
			large + "\r\n" +
			"--" + boundary + "--\r\n",
	)
	request := httptest.NewRequest(http.MethodPost, "/upload", body)
	request.Header.Set("Content-Type", "multipart/form-data; boundary="+boundary)
	_, _, _, err := readUploadMultipartWithLimitsInDir(request, 16, 10, 100, t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "multipart field too large") {
		t.Fatalf("oversized unknown field err=%v, want multipart field too large", err)
	}
}

func TestReadUploadMultipartRejectsAggregateByteLimit(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, name := range []string{"one.txt", "two.txt"} {
		part, err := writer.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, "four"); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/upload", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	tempRoot := t.TempDir()
	parts, _, _, err := readUploadMultipartWithLimitsInDir(request, 16, 10, 5, tempRoot)
	if !errors.Is(err, errUploadMultipartLimit) {
		t.Fatalf("aggregate limit err=%v, want errUploadMultipartLimit", err)
	}
	if parts != nil {
		t.Fatalf("aggregate limit returned spooled parts: %+v", parts)
	}
	if entries, readErr := os.ReadDir(tempRoot); readErr != nil || len(entries) != 0 {
		t.Fatalf("aggregate limit left spool entries=%v err=%v", entries, readErr)
	}
}

func TestReadUploadMultipartRejectsFileCountLimit(t *testing.T) {
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, name := range []string{"one.txt", "two.txt", "three.txt"} {
		part, err := writer.CreateFormFile("files", name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := io.WriteString(part, "x"); err != nil {
			t.Fatal(err)
		}
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/upload", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	tempRoot := t.TempDir()
	parts, _, _, err := readUploadMultipartWithLimitsInDir(request, 16, 2, 100, tempRoot)
	if !errors.Is(err, errUploadMultipartLimit) {
		t.Fatalf("file count limit err=%v, want errUploadMultipartLimit", err)
	}
	if parts != nil {
		t.Fatalf("file count limit returned spooled parts: %+v", parts)
	}
	if entries, readErr := os.ReadDir(tempRoot); readErr != nil || len(entries) != 0 {
		t.Fatalf("file count limit left spool entries=%v err=%v", entries, readErr)
	}
}

func TestUploadFilenameKeepsUnixBackslashLiteral(t *testing.T) {
	if filepath.Separator == '\\' {
		t.Skip("backslash is a path separator on Windows")
	}
	got, ok := uploadRelativeName(&uploadPart{Filename: `a\b.txt`}, nil, 0)
	if !ok || got != `a\b.txt` {
		t.Fatalf("upload filename=%q ok=%v, want literal Unix backslash", got, ok)
	}
}

func TestUploadFilenamePreservesWhitespace(t *testing.T) {
	got, ok := uploadRelativeName(&uploadPart{Filename: " report.txt "}, nil, 0)
	if !ok || got != " report.txt " {
		t.Fatalf("upload filename=%q ok=%v, want filename whitespace preserved", got, ok)
	}
}

func TestUploadCandidatePreservesDotfileSuffix(t *testing.T) {
	occupied := map[string]bool{".config.json": true}
	got, found, err := uploadCandidate(".config.json", func(path string) (bool, error) {
		return occupied[path], nil
	})
	if err != nil || !found || got != ".config_1.json" {
		t.Fatalf("upload candidate=%q found=%v err=%v, want .config_1.json", got, found, err)
	}
}

func TestWriteFileDefaultsMissingContentToEmpty(t *testing.T) {
	root := t.TempDir()
	session := "s-empty-content"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	handlers := &WorkspaceWriteHandlers{Resolver: workspace.NewResolver(root)}
	request := httptest.NewRequest(
		http.MethodPut,
		"/api/sessions/"+session+"/files/empty.txt",
		bytes.NewBufferString(`{}`),
	)
	recorder := httptest.NewRecorder()
	handlers.writeFile(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("missing content status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if got, err := os.ReadFile(filepath.Join(workspaceRoot, "empty.txt")); err != nil || len(got) != 0 {
		t.Fatalf("empty file content=%q err=%v", got, err)
	}

	request = httptest.NewRequest(
		http.MethodPut,
		"/api/sessions/"+session+"/files/invalid.txt",
		bytes.NewBufferString(`{"content":123}`),
	)
	recorder = httptest.NewRecorder()
	handlers.writeFile(recorder, request)
	if recorder.Code != http.StatusUnprocessableEntity {
		t.Fatalf("invalid content status=%d body=%s", recorder.Code, recorder.Body.String())
	}
}

// recordingUploadDelegate records the size of every body handed to the daemon so
// a test can assert the upload path did not truncate before forwarding.
type recordingUploadDelegate struct {
	ownerProbeDaemonDelegate
	DaemonMutationDelegate
	sizes chan int64
}

func (d *recordingUploadDelegate) Upload(_ context.Context, _ string, files []DaemonUpload) (DaemonUploadResult, error) {
	for _, file := range files {
		n, err := io.Copy(io.Discard, file.Content)
		if err != nil {
			return DaemonUploadResult{}, err
		}
		d.sizes <- n
	}
	return DaemonUploadResult{Uploaded: []string{"archive.zip"}}, nil
}

// TestDaemonUploadAcceptsBodyAboveTheFormerDaemonLimit pins the fix for the
// unexplained 413: a daemon-backed session must accept the same per-file size as
// a local session instead of a separate 32 MiB ceiling.
func TestDaemonUploadAcceptsBodyAboveTheFormerDaemonLimit(t *testing.T) {
	const formerDaemonLimit = int64(32 << 20)
	body := bytes.Repeat([]byte("x"), int(formerDaemonLimit)+1)

	var encoded bytes.Buffer
	writer := multipart.NewWriter(&encoded)
	part, err := writer.CreateFormFile("files", "archive.zip")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := part.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}

	sizes := make(chan int64, 1)
	handlers := &WorkspaceWriteHandlers{
		DaemonSession: func(context.Context, string, string) (DaemonFileDelegate, bool, error) {
			return &recordingUploadDelegate{sizes: sizes}, true, nil
		},
	}
	request := httptest.NewRequest(http.MethodPost, "/sessions/s1/upload/.", &encoded)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request = request.WithContext(auth.WithUserIdentityForTest(request.Context(), "u1", "u1"))
	recorder := httptest.NewRecorder()
	handlers.upload(recorder, request)

	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	var response struct {
		Uploaded []string           `json:"uploaded"`
		Failed   []string           `json:"failed"`
		Results  []uploadFileResult `json:"results"`
	}
	if err := json.Unmarshal(recorder.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Uploaded) != 1 || len(response.Failed) != 0 {
		t.Fatalf("uploaded=%v failed=%v", response.Uploaded, response.Failed)
	}
	select {
	case got := <-sizes:
		if got != int64(len(body)) {
			t.Fatalf("delegate received %d bytes, want %d", got, len(body))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("delegate never received the upload body")
	}
}

func TestUploadSpoolFailureIsNotReportedAsInvalidUpload(t *testing.T) {
	t.Setenv("TMPDIR", filepath.Join(t.TempDir(), "missing"))
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/sessions/s1/upload/.", &body)
	request.Header.Set("Content-Type", writer.FormDataContentType())
	request = request.WithContext(auth.WithUserIdentityForTest(request.Context(), "u1", "u1"))
	response := httptest.NewRecorder()
	(&WorkspaceWriteHandlers{}).upload(response, request)

	if response.Code != http.StatusInternalServerError ||
		response.Body.String() != "{\"detail\":\"暂存上传文件失败\"}\n" {
		t.Fatalf("status=%d response=%s", response.Code, response.Body.String())
	}
}
