package tools

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/platformtools"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type mediaFiles struct {
	fakeEnvironment
	data []byte
}

func (f *mediaFiles) WriteFile(_ context.Context, name string, data []byte, _ ...string) error {
	f.path = name
	f.data = append([]byte(nil), data...)
	return f.fileErr
}

func TestMediaSavedAsSessionArtifactWithoutForwardingCredentials(t *testing.T) {
	asset := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("X-User-ID") != "" {
			t.Error("credential leaked to asset host")
		}
		w.Header().Set("Content-Type", "image/png")
		w.Write([]byte("image-content"))
	}))
	defer asset.Close()
	previous := http.DefaultTransport
	http.DefaultTransport = asset.Client().Transport
	defer func() { http.DefaultTransport = previous }()
	calls := 0
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		var input platformtools.APIRequest
		if json.NewDecoder(r.Body).Decode(&input) != nil || input.UserID != "alice" || input.SessionID != "s1" || input.Token != "user-pat" || (input.Path != "/api/media/images" && input.Path != "/api/media/images/request-one") {
			t.Error("trusted session scope lost")
		}
		body, _ := json.Marshal(map[string]any{"request_id": "request-one", "data": []map[string]string{{"url": asset.URL + "/image"}}})
		json.NewEncoder(w).Encode(platformtools.APIResponse{Status: 200, Body: body})
	}))
	defer gateway.Close()
	api, _ := serverapi.New(gateway.URL, make([]byte, 32))
	api.EnablePluginGateway(gateway.URL)
	files := &mediaFiles{}
	d := &Dispatcher{api: api, lookup: serverapi.Lookup{SessionID: "s1", UserID: "alice"}, env: map[string]string{"BLADE_API_TOKEN": "user-pat"}, execution: files, spec: serverapi.RunSpec{Mode: "executing", CWD: "/workspace/project", WorkspaceRoot: "/workspace/project", RuntimeHome: "/root"}}
	result := d.platformRun(context.Background(), "media", "image_generate", map[string]any{"model": "configured-image", "prompt": "test"})
	if result.IsError || string(files.data) != "image-content" || !strings.HasPrefix(files.path, "/workspace/project/generated-") || calls != 1 {
		t.Fatalf("result=%+v file=%s calls=%d", result, files.path, calls)
	}
	artifact, _ := result.Metadata["artifact"].(map[string]any)
	if artifact["content_type"] != "image/png" || artifact["file_path"] == "" || strings.Contains(result.Output, asset.URL) || !strings.Contains(result.Output, "request-one") {
		t.Fatalf("artifact=%v output=%s", artifact, result.Output)
	}
	files.fileErr = errors.New("storage unavailable")
	failure := d.platformRun(context.Background(), "media", "image_query", map[string]any{"request_id": "request-one"})
	if !failure.IsError || failure.Metadata != nil || !strings.Contains(failure.Output, "request-one") || !strings.Contains(failure.Output, "platform:media/image_query") || strings.Contains(failure.Output, asset.URL) || calls != 2 {
		t.Fatalf("recovery lost=%+v calls=%d", failure, calls)
	}

}
