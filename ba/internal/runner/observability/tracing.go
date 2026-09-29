package observability

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// Tracing shares the existing server's TRACING_BACKENDS, JSONL and OTLP
// settings. Neither exporter is required for offline runner execution.
type Tracing struct {
	mu       sync.Mutex
	file     *os.File
	tracer   trace.Tracer
	provider *sdktrace.TracerProvider
}

func NewTracing(ctx context.Context) (*Tracing, error) {
	result := &Tracing{}
	backends := strings.ToLower(os.Getenv("TRACING_BACKENDS"))
	enabled := func(name string) bool {
		if backends == "" {
			return true
		}
		for _, item := range strings.Split(backends, ",") {
			if strings.TrimSpace(item) == name {
				return true
			}
		}
		return false
	}
	if path := strings.TrimSpace(os.Getenv("BLADE_TRACE_JSONL_PATH")); path != "" && enabled("jsonl") {
		if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
			fmt.Fprintf(os.Stderr, "runner JSONL tracing disabled: %T\n", err)
		} else {
			file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0600)
			if err != nil {
				fmt.Fprintf(os.Stderr, "runner JSONL tracing disabled: %T\n", err)
			} else {
				result.file = file
			}
		}
	}
	if (os.Getenv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT") != "" || os.Getenv("OTEL_EXPORTER_OTLP_ENDPOINT") != "") && enabled("otel") {
		exporter, err := otlptracehttp.New(ctx)
		if err != nil {
			fmt.Fprintf(os.Stderr, "runner OTLP tracing disabled: %T\n", err)
		} else {
			serviceName := os.Getenv("OTEL_SERVICE_NAME")
			if serviceName == "" {
				serviceName = "blade-agent-runner"
			}
			result.provider = sdktrace.NewTracerProvider(
				sdktrace.WithBatcher(exporter),
				sdktrace.WithResource(resource.NewWithAttributes("", attribute.String("service.name", serviceName))),
			)
			otel.SetTracerProvider(result.provider)
			result.tracer = result.provider.Tracer("blade-agent-runner")
		}
	}
	return result, nil
}

func (t *Tracing) Close(ctx context.Context) error {
	if t == nil {
		return nil
	}
	var err error
	if t.provider != nil {
		err = t.provider.Shutdown(ctx)
	}
	if t.file != nil {
		if closeErr := t.file.Close(); err == nil {
			err = closeErr
		}
	}
	return err
}

// Start records lifecycle and bounded metadata only. Callers never pass
// prompts, tool argument values, credentials or response bodies into fields.
func (t *Tracing) Start(ctx context.Context, startEvent, endEvent, sessionID, runID string, fields map[string]any) (context.Context, func(map[string]any)) {
	if t == nil {
		return ctx, func(map[string]any) {}
	}
	started := time.Now()
	var span trace.Span
	if t.tracer != nil {
		ctx, span = t.tracer.Start(ctx, startEvent, trace.WithAttributes(
			attribute.String("session.id", sessionID), attribute.String("run.id", runID),
		))
	}
	t.write(startEvent, sessionID, runID, fields, ctx)
	return ctx, func(result map[string]any) {
		completed := map[string]any{"duration_ms": time.Since(started).Milliseconds()}
		for key, value := range result {
			completed[key] = value
		}
		t.write(endEvent, sessionID, runID, completed, ctx)
		if span != nil {
			if status, ok := result["status"].(string); ok {
				span.SetAttributes(attribute.String("status", status))
			}
			span.End()
		}
	}
}

func (t *Tracing) write(event, sessionID, runID string, fields map[string]any, ctx context.Context) {
	if t.file == nil {
		return
	}
	record := map[string]any{
		"ts": time.Now().UTC().Format(time.RFC3339Nano), "event": event,
		"session_id": sessionID, "chat_run_id": runID, "loop_name": "root",
	}
	if id := trace.SpanContextFromContext(ctx).TraceID(); id.IsValid() {
		record["trace_id"] = id.String()
	}
	for key, value := range fields {
		record[key] = value
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		return
	}
	t.mu.Lock()
	_, _ = t.file.Write(append(encoded, '\n'))
	t.mu.Unlock()
}
