package server

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

func TestHistoryReadsKeepInlineImagesWithoutTakingWriterLock(t *testing.T) {
	const imageURL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"
	for _, busy := range []bool{false, true} {
		name := "idle"
		if busy {
			name = "active-writer"
		}
		t.Run(name, func(t *testing.T) {
			workspace := t.TempDir()
			root := filepath.Join(workspace, "s1")
			historyDir := filepath.Join(root, ".blade", "history")
			for _, dir := range []string{filepath.Join(root, "workspace"), filepath.Join(historyDir, "subagents")} {
				if err := os.MkdirAll(dir, 0700); err != nil {
					t.Fatal(err)
				}
			}
			original := []byte(`{"kind":"message","id":"image","message":{"role":"user","content":[{"type":"image_url","image_url":{"url":"` + imageURL + `"}}]}}` + "\n")
			for _, file := range []string{"session.jsonl", "subagents/agent-child.jsonl"} {
				if err := os.WriteFile(filepath.Join(historyDir, file), original, 0600); err != nil {
					t.Fatal(err)
				}
			}
			var writer *sessions.Writer
			if busy {
				var err error
				writer, err = sessions.OpenWriter(workspace, "s1", nil)
				if err != nil {
					t.Fatal(err)
				}
				defer writer.Close()
			}
			loader := NewFileHistoryLoader(workspace)
			projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
				return projections.NewBuilder(projections.BuilderOptions{})
			})
			if err != nil {
				t.Fatal(err)
			}
			handler, err := NewHistoryHandler(loader, projector)
			if err != nil {
				t.Fatal(err)
			}
			response := httptest.NewRecorder()
			turns := httptest.NewRecorder()
			var snapshot HistorySnapshot
			done := make(chan error, 1)
			go func() {
				handler.Messages(response, requestForHistory("/api/sessions/s1/messages"))
				handler.Turns(turns, requestForHistory("/api/sessions/s1/turns"))
				var err error
				snapshot, err = loader.Load(context.Background(), "s1")
				done <- err
			}()
			select {
			case err := <-done:
				if err != nil {
					t.Fatal(err)
				}
			case <-time.After(2 * time.Second):
				if writer != nil {
					writer.Close()
					<-done
				}
				t.Fatal("history read waited for the active writer")
			}
			if response.Code != http.StatusOK || !bytes.Contains(response.Body.Bytes(), []byte(imageURL)) {
				t.Fatalf("image missing from REST snapshot: status=%d body=%s", response.Code, response.Body.String())
			}
			if turns.Code != http.StatusOK || !bytes.Contains(turns.Body.Bytes(), []byte(imageURL)) {
				t.Fatalf("image missing from projected turns: status=%d body=%s", turns.Code, turns.Body.String())
			}
			child := snapshot.Subagents["child"]
			if len(child) != 1 || !bytes.Contains(child[0].Message, []byte(imageURL)) {
				t.Fatalf("image missing from child snapshot: %+v", snapshot.Subagents)
			}
			for _, file := range []string{"session.jsonl", "subagents/agent-child.jsonl"} {
				got, err := os.ReadFile(filepath.Join(historyDir, file))
				if err != nil || !bytes.Equal(got, original) {
					t.Fatalf("read changed %s: %s, %v", file, got, err)
				}
			}
			if _, err := os.Stat(filepath.Join(historyDir, "media")); !os.IsNotExist(err) {
				t.Fatalf("read created image assets: %v", err)
			}
			if writer != nil {
				if _, err := writer.Append(context.Background(), sessions.Entry{Kind: "run_end"}); err != nil {
					t.Fatalf("read disturbed active writer: %v", err)
				}
			}
		})
	}
}
