package server

import (
	"flag"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
)

var turnsHistoryFile = flag.String("turns-history-bench-file", "", "manual large journal for actual Turns handler profiling")

func BenchmarkLargeHistoryTurns(b *testing.B) {
	if *turnsHistoryFile == "" {
		b.Skip("pass -turns-history-bench-file")
	}
	workspace := b.TempDir()
	if err := os.MkdirAll(filepath.Join(workspace, "s1", "workspace"), 0700); err != nil {
		b.Fatal(err)
	}
	folder := filepath.Join(workspace, "s1", ".blade", "history")
	if err := os.MkdirAll(folder, 0700); err != nil {
		b.Fatal(err)
	}
	data, err := os.ReadFile(*turnsHistoryFile)
	if err != nil {
		b.Fatal(err)
	}
	if err = os.WriteFile(filepath.Join(folder, "session.jsonl"), data, 0600); err != nil {
		b.Fatal(err)
	}
	factory, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	if err != nil {
		b.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), factory)
	if err != nil {
		b.Fatal(err)
	}
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		request := httptest.NewRequest("GET", "/api/sessions/s1/turns?limit=40", nil)
		request.SetPathValue("session_id", "s1")
		response := httptest.NewRecorder()
		handler.Turns(response, request)
		if response.Code != 200 {
			b.Fatalf("HTTP %d: %s", response.Code, response.Body.String())
		}
	}
}
