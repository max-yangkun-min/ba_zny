//go:build !windows

package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestDetailAndSearchWaitForConfigurationPublicationAndListReturnsImmediately(t *testing.T) {
	for _, reader := range []string{"detail", "list", "search"} {
		for _, commit := range []bool{true, false} {
			if reader == "list" && !commit {
				continue
			}
			name := reader + "-commit"
			if !commit {
				name = reader + "-rollback"
			}
			t.Run(name, func(t *testing.T) {
				workspace := t.TempDir()
				root := filepath.Join(workspace, "owned", ".blade")
				if err := os.MkdirAll(root, 0700); err != nil {
					t.Fatal(err)
				}
				writer, err := os.OpenFile(filepath.Join(root, "configuration.lock"), os.O_CREATE|os.O_RDWR, 0600)
				if err != nil {
					t.Fatal(err)
				}
				defer writer.Close()
				if err := unix.Flock(int(writer.Fd()), unix.LOCK_EX); err != nil {
					t.Fatal(err)
				}
				defer unix.Flock(int(writer.Fd()), unix.LOCK_UN)
				meta := filepath.Join(workspace, ".resource-meta", "owned")
				if err := os.MkdirAll(meta, 0700); err != nil {
					t.Fatal(err)
				}
				configPath := filepath.Join(meta, "session-configuration.json")
				if err := os.WriteFile(configPath, []byte(`{"enable_thinking":false}`), 0600); err != nil {
					t.Fatal(err)
				}
				db := sessionHandlerDB(t)
				if _, err := db.Exec(`UPDATE sessions SET model='old-model' WHERE id='owned'`); err != nil {
					t.Fatal(err)
				}
				handler := NewSessionHandler(db, sessionHandlerAuth(t, "u1"), workspace)
				search := NewSearchHandler(db, nil, workspace)
				done := make(chan map[string]any, 1)
				go func() {
					if reader == "search" {
						payload, err := search.searchConfigurationPayload(context.Background(), "owned")
						if err != nil {
							done <- map[string]any{"error": err.Error()}
							return
						}
						encoded, _ := json.Marshal(payload)
						var wire map[string]any
						_ = json.Unmarshal(encoded, &wire)
						done <- wire
						return
					}
					path := "/api/sessions/owned"
					if reader == "list" {
						path = "/api/sessions"
					}
					response := httptest.NewRecorder()
					handler.ServeHTTP(response, httptest.NewRequest(http.MethodGet, path, nil))
					if response.Code != http.StatusOK {
						done <- map[string]any{"error": response.Body.String()}
						return
					}
					var payload map[string]any
					if err := json.Unmarshal(response.Body.Bytes(), &payload); err != nil {
						done <- map[string]any{"error": err.Error()}
						return
					}
					if reader == "list" {
						payload = payload["items"].([]any)[0].(map[string]any)
					}
					done <- payload
				}()
				if reader == "list" {
					select {
					case payload := <-done:
						if payload["model"] != "old-model" || payload["enable_thinking"] != false {
							t.Fatalf("list missed the current values: %#v", payload)
						}
					case <-time.After(time.Second):
						t.Fatal("list waited for a detail lock")
					}
					return
				}
				select {
				case payload := <-done:
					t.Fatalf("read partial publication: %#v", payload)
				case <-time.After(50 * time.Millisecond):
				}
				model, thinking := "next-model", false
				if commit {
					if _, err := db.Exec(`UPDATE sessions SET model='next-model' WHERE id='owned'`); err != nil {
						t.Fatal(err)
					}
				} else {
					model, thinking = "old-model", true
					if err := os.WriteFile(configPath, []byte(`{"enable_thinking":true}`), 0600); err != nil {
						t.Fatal(err)
					}
				}
				if err := unix.Flock(int(writer.Fd()), unix.LOCK_UN); err != nil {
					t.Fatal(err)
				}
				select {
				case payload := <-done:
					if payload["model"] != model || payload["enable_thinking"] != thinking {
						t.Fatalf("mixed configuration: %#v", payload)
					}
				case <-time.After(time.Second):
					t.Fatal("projection did not resume")
				}
			})
		}
	}
}
