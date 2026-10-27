package feishu

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/pluginconfig"
)

const testArtifactID = "artifact-0123456789abcdef0123456789abcdef"

func TestArtifactBrokerKeepsOwnerBindingAndPATPrivate(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	var calls atomic.Int32
	payload := []byte("selected attachment")
	sum := sha256.Sum256(payload)
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method == http.MethodPost {
			if r.URL.Path != "/v1/connections/sw-alice/files" {
				t.Error(r.URL.Path)
			}
			if err := r.ParseMultipartForm(1024); err != nil {
				t.Error(err)
				return
			}
			defer r.MultipartForm.RemoveAll()
			file, header, err := r.FormFile("file")
			if err != nil {
				t.Error(err)
				return
			}
			defer file.Close()
			raw, _ := io.ReadAll(file)
			if !bytes.Equal(raw, payload) || header.Filename != "report.txt" || r.FormValue("request_id") != "original-request" {
				t.Error("multipart changed", header.Filename, r.FormValue("request_id"))
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"artifact_id": testArtifactID, "name": "report.txt", "size": len(payload), "sha256": hex.EncodeToString(sum[:]), "content_type": "text/plain", "reference_scope": map[string]any{"connection_id": "sw-alice", "app_id": "app-current", "pat": "must-not-leak"}, "download_path": "https://untrusted.example/file", "pat": "must-not-leak"})
			return
		}
		if r.URL.Path != "/v1/connections/sw-alice/files/"+testArtifactID {
			t.Error(r.URL.Path)
		}
		w.Header().Set("X-Artifact-SHA256", hex.EncodeToString(sum[:]))
		w.Header().Set("Content-Disposition", `attachment; filename="report.txt"`)
		w.Write(payload)
	})
	artifact, err := b.UploadArtifact(context.Background(), id, "", "../../report.txt", "original-request", bytes.NewReader(payload), int64(len(payload)))
	if err != nil {
		t.Fatal(err)
	}
	raw, _ := json.Marshal(artifact)
	if strings.Contains(string(raw), "must-not-leak") || strings.Contains(string(raw), "sk-blade") || strings.Contains(string(raw), "untrusted.example") {
		t.Fatal("transport/private fields exposed", string(raw))
	}
	download, err := b.DownloadArtifact(context.Background(), id, "", testArtifactID)
	if err != nil {
		t.Fatal(err)
	}
	data, _ := io.ReadAll(download.Body)
	download.Body.Close()
	if !bytes.Equal(data, payload) || download.Name != "report.txt" {
		t.Fatal("download changed", download.Name, string(data))
	}
	for _, foreign := range []pluginconfig.Identity{{OrgID: "org", UserID: "bob"}, {OrgID: "other", UserID: "alice"}} {
		if _, err = b.UploadArtifact(context.Background(), foreign, "sk-blade-v3-alice", "file", "request", bytes.NewReader(nil), 0); err == nil {
			t.Fatal("foreign binding uploaded")
		}
		if _, err = b.DownloadArtifact(context.Background(), foreign, "sk-blade-v3-alice", testArtifactID); err == nil {
			t.Fatal("foreign binding downloaded")
		}
	}
	for _, bad := range []string{"../secrets", "https://elsewhere.example/file", "artifact-bad"} {
		if _, err = b.DownloadArtifact(context.Background(), id, "", bad); err == nil {
			t.Fatal("invalid artifact accepted", bad)
		}
	}
	if _, err = b.UploadArtifact(context.Background(), id, "", "file", "request", bytes.NewReader(nil), ArtifactLimit+1); err == nil {
		t.Fatal("oversize upload accepted")
	}
	if _, err = b.UploadArtifact(context.Background(), id, "sk-blade-v3-web-session", "file", "request", bytes.NewReader(nil), 0); err == nil {
		t.Fatal("session token sent to SW")
	}
	if calls.Load() != 2 {
		t.Fatal("invalid requests reached SW", calls.Load())
	}
}

func TestArtifactDownloadDoesNotFollowRedirectOrExposeSWError(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	var followed atomic.Bool
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { followed.Store(true) }))
	defer target.Close()
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", target.URL)
		w.WriteHeader(http.StatusFound)
		w.Write([]byte(`{"detail":"secret upstream data"}`))
	})
	_, err := b.DownloadArtifact(context.Background(), id, "", testArtifactID)
	if err == nil || followed.Load() || strings.Contains(err.Error(), "secret") {
		t.Fatal(err, followed.Load())
	}
}

func TestArtifactDownloadRejectsOversizeBeforeReadingBytes(t *testing.T) {
	b, id := setup(t)
	fakeSW(t, b, nil)
	enable(t, b, id)
	fakeSW(t, b, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Artifact-SHA256", strings.Repeat("a", 64))
		w.Header().Set("Content-Length", "20971521")
		w.WriteHeader(200)
	})
	file, err := b.DownloadArtifact(context.Background(), id, "", testArtifactID)
	if err == nil || file != nil {
		t.Fatal("oversize artifact opened", file, err)
	}
}
