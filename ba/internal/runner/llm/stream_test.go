package llm

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestStreamPresentationMatchesSharedWire(t *testing.T) {
	data, err := os.ReadFile("../testdata/stream_presentation.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		ProviderDeltas []json.RawMessage `json:"provider_deltas"`
		Deltas         []DeltaEvent      `json:"deltas"`
		Message        Message           `json:"message"`
	}
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatal(err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		for _, delta := range fixture.ProviderDeltas {
			wire, err := json.Marshal(delta)
			if err != nil {
				t.Error(err)
				return
			}
			fmt.Fprintf(w, "data: {\"choices\":[{\"delta\":%s}]}\n\n", wire)
		}
		fmt.Fprint(w, "data: {\"choices\":[],\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":8}}\n\ndata: [DONE]\n\n")
	}))
	defer server.Close()
	var deltas []DeltaEvent
	message, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "test-model"}, func(delta DeltaEvent) { deltas = append(deltas, delta) })
	if err != nil {
		t.Fatal(err)
	}
	if message.DurationMS == nil || message.FirstTokenMS == nil || message.StreamDurationMS == nil || *message.DurationMS < *message.FirstTokenMS || *message.DurationMS < *message.StreamDurationMS {
		t.Fatalf("missing real timing: %+v", message)
	}
	if _, err := time.Parse(time.RFC3339Nano, message.StartedAt); err != nil {
		t.Fatal(err)
	}
	if len(deltas) == 0 || deltas[0].FirstTokenMS == nil || deltas[0].StartedAt != message.StartedAt || *deltas[0].FirstTokenMS != *message.FirstTokenMS {
		t.Fatalf("live and durable first output timing differ: deltas=%v message=%v", deltas, message)
	}
	// Only observed clock values vary; every actual provider delta, block,
	// call identity/argument, usage and model field matches the shared fixture.
	deltas[0].FirstTokenMS, deltas[0].StartedAt = fixture.Deltas[0].FirstTokenMS, fixture.Deltas[0].StartedAt
	message.StartedAt, message.DurationMS = fixture.Message.StartedAt, fixture.Message.DurationMS
	message.FirstTokenMS, message.StreamDurationMS = fixture.Message.FirstTokenMS, fixture.Message.StreamDurationMS
	if !reflect.DeepEqual(deltas, fixture.Deltas) || !reflect.DeepEqual(message, fixture.Message) {
		t.Fatalf("presentation mismatch: deltas=%+v message=%+v", deltas, message)
	}
}

func TestStreamFailureReturnsOnlyVisiblePartialMessage(t *testing.T) {
	for _, failure := range []string{"eof", "invalid-frame", "provider-error", "cancel"} {
		t.Run(failure, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"partial\",\"reasoning\":\"consider\",\"tool_calls\":[{\"index\":0,\"id\":\"call\",\"function\":{\"name\":\"Bash\",\"arguments\":\"{\"}}]}}]}\n\n")
				w.(http.Flusher).Flush()
				if failure == "cancel" {
					<-r.Context().Done()
				} else if failure == "invalid-frame" {
					fmt.Fprint(w, "data: {bad-json\n\n")
				} else if failure == "provider-error" {
					fmt.Fprint(w, "data: {\"error\":{\"message\":\"provider failed\"}}\n\ndata: [DONE]\n\n")
				}
			}))
			defer server.Close()
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			message, err := New().Complete(ctx, Request{URL: server.URL, Model: "m"}, func(delta DeltaEvent) {
				if failure == "cancel" && delta.Type == "llm:tool_call:arguments:delta" {
					cancel()
				}
			})
			if err == nil || failure == "cancel" && !errors.Is(err, context.Canceled) {
				t.Fatalf("failure=%s error=%v", failure, err)
			}
			if message.Content != "partial" || message.Reasoning != "consider" || len(message.ToolCalls) != 1 || message.ToolCalls[0].Function.Arguments != "{" || len(message.Blocks) != 3 || message.DurationMS == nil || message.StreamDurationMS == nil {
				t.Fatalf("visible output lost: %+v", message)
			}
			if message.Error || message.Interrupted {
				t.Fatal("provider client must leave run outcome to the loop")
			}
		})
	}
}

func TestStreamIdleRetryDiscardsAbandonedBlocksAndTiming(t *testing.T) {
	var attempts atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if attempts.Add(1) == 1 {
			fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"abandoned\",\"tool_calls\":[{\"index\":0,\"id\":\"old\",\"function\":{\"name\":\"Bash\",\"arguments\":\"{\"}}]}}]}\n\n")
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"thinking\":\"new reasoning\",\"content\":\"new partial\"}}]}\n\n")
	}))
	defer server.Close()
	client := New()
	client.IdleTimeout = 20 * time.Millisecond
	var events []DeltaEvent
	message, err := client.Complete(context.Background(), Request{URL: server.URL, Model: "m"}, func(event DeltaEvent) { events = append(events, event) })
	if err == nil || message.Reasoning != "new reasoning" || message.Content != "new partial" || len(message.ToolCalls) != 0 || len(message.Blocks) != 2 {
		t.Fatalf("abandoned attempt leaked: message=%+v error=%v", message, err)
	}
	resets := 0
	for _, event := range events {
		if event.Reset {
			resets++
		}
	}
	if resets != 3 || attempts.Load() != 4 || events[len(events)-2].StartedAt != message.StartedAt {
		t.Fatalf("retry timing/reset: events=%v message=%+v", events, message)
	}
	if message.FirstTokenMS == nil || *message.FirstTokenMS < 20 || message.StartedAt != events[0].StartedAt {
		t.Fatalf("logical request timing omitted the retry wait: %+v", message)
	}
}

func TestProviderErrorRedactsCredentialsAndKeepsErrorKind(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprint(w, `{"error":{"code":"context_length_exceeded","message":"echo api-secret and Bearer header-secret"}}`)
	}))
	defer server.Close()
	_, err := New().Complete(context.Background(), Request{URL: server.URL, Model: "m", APIKey: "api-secret", Headers: map[string]string{"Authorization": "Bearer header-secret"}}, nil)
	if !errors.Is(err, ErrContextLengthExceeded) || strings.Contains(err.Error(), "api-secret") || strings.Contains(err.Error(), "header-secret") {
		t.Fatalf("unsafe provider error: %v", err)
	}
}

func BenchmarkStreamAccumulatorContent(b *testing.B) {
	fragment := strings.Repeat("x", 32)
	b.SetBytes(64 << 10)
	b.ReportAllocs()
	for b.Loop() {
		stream := newStreamAccumulator("model", time.Now(), nil, nil)
		for range 2048 {
			stream.appendText("text", fragment)
		}
		if message, err := stream.finish(time.Now()); err != nil || len(message.Content) != 64<<10 || len(message.Blocks) != 1 {
			b.Fatal("invalid accumulated message")
		}
	}
}
