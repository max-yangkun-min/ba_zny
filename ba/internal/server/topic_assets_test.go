package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/topicassets"
	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
	_ "modernc.org/sqlite"
)

type topicTestIdentity struct{}

func (topicTestIdentity) ResolveUserID(_ context.Context, r *http.Request, _ bool) (string, error) {
	id := r.Header.Get("X-Test-User")
	if id == "" {
		return "", auth.ErrUnauthorized
	}
	return id, nil
}
func topicHandlerFixture(t *testing.T) (*TopicAssetHandlers, string) {
	t.Helper()
	db, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	_, err = db.Exec(`CREATE TABLE chat_groups(id TEXT PRIMARY KEY,user_id TEXT);CREATE TABLE users(id TEXT PRIMARY KEY,username TEXT,display_name TEXT);
 CREATE TABLE chat_group_member(group_id TEXT,user_id TEXT,role TEXT,PRIMARY KEY(group_id,user_id));
 CREATE TABLE chat_group_asset(group_id TEXT,path TEXT,size INTEGER,sha256 TEXT,submitted_by TEXT,session_id TEXT,message TEXT,updated_at TEXT,PRIMARY KEY(group_id,path));
 CREATE TABLE sessions(id TEXT PRIMARY KEY,user_id TEXT,chat_group_id TEXT);CREATE TABLE session_runtime(session_id TEXT PRIMARY KEY,runtime_type TEXT);
 INSERT INTO chat_groups VALUES('topic','owner');INSERT INTO users VALUES('owner','owner',NULL),('editor','editor','编辑者'),('viewer','viewer',NULL);
 INSERT INTO chat_group_member VALUES('topic','owner','owner'),('topic','editor','editor'),('topic','viewer','viewer');
 INSERT INTO sessions VALUES('session','editor','topic'),('other','owner','topic'),('none','editor',NULL),('desktop','editor','topic');
 INSERT INTO session_runtime VALUES('session','sandbox'),('other','sandbox'),('none','sandbox'),('desktop','daemon');`)
	if err != nil {
		t.Fatal(err)
	}
	root := t.TempDir()
	client := &auth.Client{}
	client.UseIdentityResolver(topicTestIdentity{})
	return &TopicAssetHandlers{Store: topicassets.NewStore(db, false, root), Auth: client, SessionFiles: workspace.NewResolver(root)}, root
}
func topicRequest(h *TopicAssetHandlers, method, location, user string, body io.Reader, contentType string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, location, body)
	req.SetPathValue("group_id", "topic")
	req.Header.Set("X-Test-User", user)
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	out := httptest.NewRecorder()
	h.Handler().ServeHTTP(out, req)
	return out
}
func topicUpload(t *testing.T, content string, message ...string) (*bytes.Buffer, string) {
	t.Helper()
	var buffer bytes.Buffer
	writer := multipart.NewWriter(&buffer)
	if len(message) > 0 {
		if err := writer.WriteField("message", message[0]); err != nil {
			t.Fatal(err)
		}
	}
	part, err := writer.CreateFormFile("file", "report.txt")
	if err != nil {
		t.Fatal(err)
	}
	io.WriteString(part, content)
	writer.Close()
	return &buffer, writer.FormDataContentType()
}
func TestTopicAssetsHTTPPermissionsAndPrivacy(t *testing.T) {
	h, _ := topicHandlerFixture(t)
	for _, test := range []struct {
		user   string
		status int
	}{{"", 401}, {"outside", 404}, {"viewer", 403}, {"editor", 200}, {"owner", 200}} {
		body, typ := topicUpload(t, "asset", "hello")
		out := topicRequest(h, "POST", "/api/chat-groups/topic/assets/upload?path=docs/report.txt", test.user, body, typ)
		if out.Code != test.status {
			t.Fatalf("%s: %d %s", test.user, out.Code, out.Body)
		}
	}
	out := topicRequest(h, "GET", "/api/chat-groups/topic/assets/file?path=docs/report.txt", "viewer", nil, "")
	if out.Code != 200 || out.Body.String() != "asset" || out.Header().Get("Content-Security-Policy") == "" {
		t.Fatalf("read=%d %s", out.Code, out.Body)
	}
	if out = topicRequest(h, "DELETE", "/api/chat-groups/topic/assets/file?path=docs/report.txt", "viewer", nil, ""); out.Code != 403 {
		t.Fatal(out.Code)
	}
	if out = topicRequest(h, "GET", "/api/chat-groups/topic/assets/file?path=../bad", "outside", nil, ""); out.Code != 404 {
		t.Fatalf("path leaked before membership: %d", out.Code)
	}
	if out = topicRequest(h, "POST", "/api/chat-groups/topic/assets/folders", "editor", strings.NewReader(`{"path":"empty"}`), "application/json"); out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
	if out = topicRequest(h, "DELETE", "/api/chat-groups/topic/assets/file?path=docs", "editor", nil, ""); out.Code != 409 {
		t.Fatal(out.Code, out.Body)
	}
	if out = topicRequest(h, "DELETE", "/api/chat-groups/topic/assets/file?path=empty", "editor", nil, ""); out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
	if out.Body.String() != "{\"deleted\":true}\n" {
		t.Fatalf("delete wire contract: %s", out.Body)
	}
	body, typ := topicUpload(t, "private provenance")
	if out = topicRequest(h, "POST", "/api/topic-agent/files?session_id=session&path=from-session.txt", "editor", body, typ); out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
	out = topicRequest(h, "GET", "/api/chat-groups/topic/assets", "viewer", nil, "")
	if out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
	var listing topicAssetList
	if err := json.Unmarshal(out.Body.Bytes(), &listing); err != nil {
		t.Fatal(err)
	}
	for _, entry := range listing.Items {
		if entry.SessionID != nil {
			t.Fatalf("leaked source session: %+v", entry)
		}
	}
}
func TestTopicAgentSessionGuardsAndSubmitCopy(t *testing.T) {
	h, root := topicHandlerFixture(t)
	for _, test := range []struct {
		session, user string
		status        int
	}{{"other", "editor", 404}, {"none", "editor", 400}, {"desktop", "editor", 400}, {"session", "outside", 404}} {
		out := topicRequest(h, "GET", "/api/topic-agent/files?session_id="+test.session, test.user, nil, "")
		if out.Code != test.status {
			t.Fatalf("%+v status=%d %s", test, out.Code, out.Body)
		}
	}
	dir := filepath.Join(root, "session/workspace")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(dir, "report.txt")
	if err := os.WriteFile(source, []byte("draft"), 0600); err != nil {
		t.Fatal(err)
	}
	request := `{"session_id":"session","path":"report.txt","target_path":"docs/report.txt","message":"finished"}`
	out := topicRequest(h, "POST", "/api/topic-agent/files/submit", "editor", strings.NewReader(request), "application/json")
	if out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
	data, err := os.ReadFile(source)
	if err != nil || string(data) != "draft" {
		t.Fatalf("source moved: %s %v", data, err)
	}
	out = topicRequest(h, "GET", "/api/topic-agent/files/content?session_id=session&path=docs%2Freport.txt", "editor", nil, "")
	if out.Code != 200 || out.Body.String() != "draft" {
		t.Fatal(out.Code, out.Body)
	}
	h.Store.DB.Exec(`UPDATE chat_group_member SET role='viewer' WHERE user_id='editor'`)
	out = topicRequest(h, "POST", "/api/topic-agent/files/submit", "editor", strings.NewReader(request), "application/json")
	if out.Code != 403 || !strings.Contains(out.Body.String(), "只读") {
		t.Fatal(out.Code, out.Body)
	}
	h.Store.DB.Exec(`DELETE FROM chat_group_member WHERE user_id='editor'`)
	out = topicRequest(h, "GET", "/api/topic-agent/files/content?session_id=session&path=docs%2Freport.txt", "editor", nil, "")
	if out.Code != 404 {
		t.Fatal(out.Code, out.Body)
	}
}

type beforeRead struct {
	reader io.Reader
	once   func()
}

func (r *beforeRead) Read(p []byte) (int, error) {
	if r.once != nil {
		f := r.once
		r.once = nil
		f()
	}
	return r.reader.Read(p)
}
func TestTopicUploadRechecksMembershipAfterSpooling(t *testing.T) {
	h, root := topicHandlerFixture(t)
	body, typ := topicUpload(t, "payload")
	input := &beforeRead{reader: body, once: func() {
		if _, err := h.Store.DB.Exec(`DELETE FROM chat_group_member WHERE user_id='editor'`); err != nil {
			t.Fatal(err)
		}
	}}
	out := topicRequest(h, "POST", "/api/topic-agent/files?session_id=session&path=result.txt", "editor", input, typ)
	if out.Code != 404 {
		t.Fatal(out.Code, out.Body)
	}
	if _, err := os.Stat(filepath.Join(root, "topics/topic/files/result.txt")); !os.IsNotExist(err) {
		t.Fatal("uploaded after removal", err)
	}
}
func TestTopicAssetsRouteOwnership(t *testing.T) {
	for _, location := range []string{"/api/chat-groups/topic/assets", "/api/chat-groups/topic/assets/file", "/api/chat-groups/topic/assets/upload", "/api/chat-groups/topic/assets/folders", "/api/topic-agent/files", "/api/topic-agent/files/content", "/api/topic-agent/files/submit"} {
		found := false
		for _, route := range routes {
			pattern := strings.ReplaceAll(route.path, "{group_id}", "topic")
			if pattern == location {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("route not owned by Go: %s", location)
		}
	}
	for _, raw := range []string{"../bad", "/absolute", "a\\b", "x\nb"} {
		h, _ := topicHandlerFixture(t)
		out := topicRequest(h, "GET", "/api/chat-groups/topic/assets/file?path="+url.QueryEscape(raw), "viewer", nil, "")
		if out.Code != 400 {
			t.Errorf("%q: %d", raw, out.Code)
		}
	}
}

func TestTopicSubmitPreservesConfiguredLocalHomeBoundary(t *testing.T) {
	h, root := topicHandlerFixture(t)
	home := filepath.Join(root, "session/workspace/.root")
	if err := os.MkdirAll(home, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "report.txt"), []byte("local home draft"), 0600); err != nil {
		t.Fatal(err)
	}
	h.SessionFiles.AllowUserHome = func(context.Context) bool { return false }
	h.SessionFiles.UserHome = func(context.Context, string, string) (string, error) {
		t.Error("local policy bypassed")
		return "", workspace.ErrUserHomeMissing
	}
	body := strings.NewReader(`{"session_id":"session","path":"/root/report.txt","target_path":"report.txt"}`)
	out := topicRequest(h, "POST", "/api/topic-agent/files/submit", "editor", body, "application/json")
	if out.Code != 200 {
		t.Fatal(out.Code, out.Body)
	}
}
func TestTopicHandlerFailsClosedWithoutDependencies(t *testing.T) {
	out := httptest.NewRecorder()
	(&TopicAssetHandlers{}).Handler().ServeHTTP(out, httptest.NewRequest("GET", "/api/topic-agent/files", nil))
	if out.Code != 503 {
		t.Fatal(out.Code, out.Body)
	}
}

func TestTopicUploadAcceptsBoundedNonEnglishMessageInForm(t *testing.T) {
	h, _ := topicHandlerFixture(t)
	for _, length := range []int{2000, 2001} {
		message := strings.Repeat("好", length)
		body, typ := topicUpload(t, "file", message)
		out := topicRequest(h, "POST", "/api/chat-groups/topic/assets/upload?path=report.txt", "editor", body, typ)
		if length > 2000 {
			if out.Code != 400 {
				t.Fatal(out.Code, out.Body)
			}
			continue
		}
		if out.Code != 200 {
			t.Fatal(out.Code, out.Body)
		}
		var response struct {
			File topicassets.Entry `json:"file"`
		}
		if err := json.Unmarshal(out.Body.Bytes(), &response); err != nil {
			t.Fatal(err)
		}
		if response.File.Message != message {
			t.Fatalf("message truncated: %d", len(response.File.Message))
		}
	}
}

// Exercise the actual authenticated handler, SQL metadata and platform files
// through HTTP. The preview's bounded Range request must not change downloads
// or bypass the same membership/session checks used by a full read.
func TestTopicAssetHTTPPreviewRangeAndFullDownload(t *testing.T) {
	const previewBytes = 1 << 20
	h, _ := topicHandlerFixture(t)
	prefix := bytes.Repeat([]byte("0123456789abcdef"), previewBytes/16)
	payload := append(append([]byte(nil), prefix...), []byte("content beyond the preview limit")...)
	for name, content := range map[string][]byte{"report.txt": payload, "empty.txt": {}} {
		body, contentType := topicUpload(t, string(content))
		uploaded := topicRequest(h, http.MethodPost,
			"/api/chat-groups/topic/assets/upload?path="+name, "editor", body, contentType)
		if uploaded.Code != http.StatusOK {
			t.Fatalf("upload %s: status=%d body=%s", name, uploaded.Code, uploaded.Body)
		}
	}
	mux := http.NewServeMux()
	mux.Handle("GET "+topicAssetFilePath, h.Handler())
	mux.Handle("GET "+topicAgentContentPath, h.Handler())
	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)
	read := func(t *testing.T, location, user, byteRange string) (int, http.Header, []byte) {
		t.Helper()
		request, err := http.NewRequest(http.MethodGet, server.URL+location, nil)
		if err != nil {
			t.Fatal(err)
		}
		request.Header.Set("X-Test-User", user)
		if byteRange != "" {
			request.Header.Set("Range", byteRange)
		}
		response, err := server.Client().Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		content, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		return response.StatusCode, response.Header, content
	}
	location := "/api/chat-groups/topic/assets/file?path=report.txt"
	previewRange := "bytes=0-1048575"
	t.Run("preview_returns_exact_first_mebibyte", func(t *testing.T) {
		status, headers, content := read(t, location, "viewer", previewRange)
		expectedRange := "bytes 0-1048575/" + strconv.Itoa(len(payload))
		if status != http.StatusPartialContent || headers.Get("Content-Range") != expectedRange ||
			headers.Get("Content-Length") != strconv.Itoa(previewBytes) || !bytes.Equal(content, prefix) {
			t.Fatalf("preview status=%d range=%q length=%q bytes=%d", status,
				headers.Get("Content-Range"), headers.Get("Content-Length"), len(content))
		}
		if headers.Get("Accept-Ranges") != "bytes" || headers.Get("Cache-Control") != "private, no-store" {
			t.Fatalf("preview headers=%v", headers)
		}
	})
	t.Run("full_get_is_not_truncated", func(t *testing.T) {
		status, headers, content := read(t, location, "viewer", "")
		if status != http.StatusOK || headers.Get("Content-Range") != "" ||
			headers.Get("Content-Length") != strconv.Itoa(len(payload)) || !bytes.Equal(content, payload) {
			t.Fatalf("full GET status=%d range=%q length=%q bytes=%d", status,
				headers.Get("Content-Range"), headers.Get("Content-Length"), len(content))
		}
	})
	t.Run("explicit_download_is_not_truncated", func(t *testing.T) {
		status, headers, content := read(t, location+"&download=true", "viewer", "")
		if status != http.StatusOK || !bytes.Equal(content, payload) ||
			!strings.HasPrefix(headers.Get("Content-Disposition"), "attachment;") {
			t.Fatalf("download status=%d disposition=%q bytes=%d", status,
				headers.Get("Content-Disposition"), len(content))
		}
	})
	t.Run("empty_file_ignores_valid_range", func(t *testing.T) {
		// ServeContent intentionally returns 200, not 416, for an empty file:
		// clients are allowed to send a fixed bounded Range before knowing size.
		status, headers, content := read(t,
			"/api/chat-groups/topic/assets/file?path=empty.txt", "viewer", previewRange)
		if status != http.StatusOK || len(content) != 0 || headers.Get("Content-Length") != "0" || headers.Get("Content-Range") != "" {
			t.Fatalf("empty preview status=%d range=%q length=%q bytes=%d", status,
				headers.Get("Content-Range"), headers.Get("Content-Length"), len(content))
		}
	})
	t.Run("out_of_bounds_nonempty_range_returns_416", func(t *testing.T) {
		status, headers, _ := read(t, location, "viewer", "bytes="+strconv.Itoa(len(payload))+"-")
		if status != http.StatusRequestedRangeNotSatisfiable || headers.Get("Content-Range") != "bytes */"+strconv.Itoa(len(payload)) {
			t.Fatalf("out of range status=%d range=%q", status, headers.Get("Content-Range"))
		}
	})
	t.Run("range_requires_authentication_and_current_membership", func(t *testing.T) {
		for _, test := range []struct {
			user   string
			status int
		}{{"", http.StatusUnauthorized}, {"outside", http.StatusNotFound}} {
			status, headers, content := read(t, location, test.user, previewRange)
			if status != test.status || headers.Get("Content-Range") != "" || bytes.Contains(content, prefix[:32]) {
				t.Fatalf("user=%q status=%d range=%q body=%s", test.user, status, headers.Get("Content-Range"), content)
			}
		}
		if _, err := h.Store.DB.Exec(`DELETE FROM chat_group_member WHERE group_id='topic' AND user_id='viewer'`); err != nil {
			t.Fatal(err)
		}
		for _, byteRange := range []string{previewRange, ""} {
			status, headers, _ := read(t, location+"&download=true", "viewer", byteRange)
			if status != http.StatusNotFound || headers.Get("Content-Range") != "" {
				t.Fatalf("removed member status=%d range=%q", status, headers.Get("Content-Range"))
			}
		}
	})
	t.Run("agent_range_still_requires_session_ownership", func(t *testing.T) {
		agentLocation := "/api/topic-agent/files/content?session_id=session&path=report.txt"
		status, _, content := read(t, agentLocation, "editor", previewRange)
		if status != http.StatusPartialContent || !bytes.Equal(content, prefix) {
			t.Fatalf("owner range status=%d bytes=%d", status, len(content))
		}
		status, headers, _ := read(t, agentLocation, "owner", previewRange)
		if status != http.StatusNotFound || headers.Get("Content-Range") != "" {
			t.Fatalf("other session owner status=%d range=%q", status, headers.Get("Content-Range"))
		}
	})
}
