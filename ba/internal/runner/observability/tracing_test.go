package observability

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestDiagnosticJSONLRecordsOnlyBoundedRunMetadata(t *testing.T) {
	path := filepath.Join(t.TempDir(), "trace.jsonl")
	t.Setenv("TRACING_BACKENDS", "jsonl")
	t.Setenv("BLADE_TRACE_JSONL_PATH", path)
	t.Setenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
	tracing, err := NewTracing(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	_, finish := tracing.Start(context.Background(), "chat.start", "chat.end", "s1", "r1", map[string]any{"message_count": 2})
	finish(map[string]any{"status": "completed"})
	if err := tracing.Close(context.Background()); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(data), `"event":"chat.start"`) || !strings.Contains(string(data), `"status":"completed"`) || strings.Count(string(data), "\n") != 2 {
		t.Fatalf("diagnostic records invalid: %s", data)
	}
}
