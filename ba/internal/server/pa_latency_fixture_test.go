package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/observability"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

type latencyQueryServer struct {
	replayPublicServer
	query         *serverapi.Client
	modelURL      string
	db            *sql.DB
	streamFailure *atomic.Bool
}

func (s latencyQueryServer) CanCompactIdle(ctx context.Context, lookup serverapi.Lookup, runID, requestID string) (bool, error) {
	return (chatqueue.Store{DB: s.db}).IdleAfterRun(ctx, lookup.SessionID, runID, requestID)
}

func (s latencyQueryServer) PrepareRun(ctx context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	prepared, err := s.query.PrepareRun(ctx, lookup)
	if err != nil {
		return prepared, err
	}
	// Provisioning and deterministic model/tool schemas belong to this fixture;
	// Python's actual spec, Context, resource and credential queries still run.
	var sources []struct {
		ID      string   `json:"id"`
		Include []string `json:"include_tools"`
	}
	body, err := os.ReadFile(filepath.Join(os.Getenv("BLADE_REPLAY_WORKSPACE"), ".resource-meta", lookup.SessionID, "mcp-sources.json"))
	if err != nil {
		return prepared, err
	}
	if err = json.Unmarshal(body, &sources); err != nil {
		return prepared, err
	}
	var publishTool string
	for _, source := range sources {
		for _, name := range source.Include {
			if name == "send_user_message" {
				publishTool = source.ID + ":send_user_message"
			}
		}
	}
	paWaitSpec(&prepared.Spec, lookup)
	for _, source := range sources {
		for _, name := range source.Include {
			prepared.Spec.ToolNames[name] = source.ID + ":" + name
		}
	}
	if publishTool != "" {
		prepared.Spec.ToolNames["send_user_message"] = publishTool
	}
	if prepared.Spec.Headless {
		prepared.Spec.ToolNames["submit_result"] = "headless:submit_result"
	}
	prepared.Spec.Provider.Model = "fixture"
	prepared.Spec.Provider.ContextWindow = 1_000_000
	prepared.Credential.LLMAPIBase = s.modelURL + "/v1"
	prepared.Credential.LLMAPIKey = "fixture"
	prepared.Credential.LLMExtraBody = map[string]any{"stream": false}
	if s.streamFailure.Load() {
		prepared.Credential.LLMExtraBody["stream"] = true
	}
	prepared.Spec.Raw, err = json.Marshal(prepared.Spec)
	return prepared, err
}

func configurePALatency(t *testing.T, mux *http.ServeMux, engine *loop.Engine, gatewayURL string, key []byte, db *sql.DB) {
	if os.Getenv("BLADE_PA_LATENCY_FIXTURE") != "1" {
		return
	}
	var mu sync.Mutex
	streamFailure := configurePAModelRecovery(mux)
	type call struct {
		At       int64           `json:"at"`
		Messages json.RawMessage `json:"messages"`
	}
	calls := []call{}
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		at := time.Now().UnixMilli()
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" {
			http.NotFound(w, r)
			return
		}
		var request struct {
			Messages json.RawMessage `json:"messages"`
			Tools    []struct {
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			} `json:"tools"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Error(err)
			http.Error(w, "invalid", 400)
			return
		}
		mu.Lock()
		calls = append(calls, call{at, request.Messages})
		number := len(calls)
		mu.Unlock()
		if streamFailure.Load() {
			w.Header().Set("Content-Type", "text/event-stream")
			// A real upstream SSE response ends halfway through a JSON frame.
			_, _ = w.Write([]byte("data: {\"choices\":[\n\n"))
			return
		}
		var messages []any
		if err := json.Unmarshal(request.Messages, &messages); err != nil {
			t.Error(err)
		}
		identity := llm.CallIdentity{RequestID: time.Now().Format("150405.000000000")}
		message := paWaitModel(llm.WithCallIdentity(r.Context(), identity), llm.Request{Messages: messages})
		if recovery, ok := paModelRecoveryMessage(messages); ok {
			message = recovery
		}
		headless := false
		for _, tool := range request.Tools {
			if tool.Function.Name == "submit_result" {
				headless = true
			}
		}
		if headless && len(message.ToolCalls) == 0 {
			call := llm.ToolCall{ID: "submit-" + identity.RequestID, Type: "function"}
			call.Function.Name = "submit_result"
			call.Function.Arguments = `{"result":"worker complete","description":"完成","err_msg":""}`
			message = llm.Message{Role: "assistant", ToolCalls: []llm.ToolCall{call}}
		}
		reason := "stop"
		if len(message.ToolCalls) > 0 {
			reason = "tool_calls"
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"id": number, "choices": []any{map[string]any{"index": 0, "message": message, "finish_reason": reason}}, "usage": map[string]any{"prompt_tokens": 100, "completion_tokens": 10, "total_tokens": 110}})
	}))
	t.Cleanup(endpoint.Close)
	query, err := serverapi.NewGateway(gatewayURL, key)
	if err != nil {
		t.Fatal(err)
	}
	query.EnablePluginGateway("")
	engine.Server = latencyQueryServer{query: query, modelURL: endpoint.URL, db: db, streamFailure: streamFailure}
	engine.Model = llm.New()
	mux.Handle("GET /fixture/metrics", observability.Handler())
	mux.HandleFunc("GET /fixture/latency", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		json.NewEncoder(w).Encode(calls)
	})
}

type latencyResponseBytes struct {
	http.ResponseWriter
	bytes int
}

func (w *latencyResponseBytes) Write(p []byte) (int, error) {
	n, err := w.ResponseWriter.Write(p)
	w.bytes += n
	return n, err
}

// latencyHTTPHandler measures completed HTTP requests, not WebSocket lifetime.
func latencyHTTPHandler(next http.Handler) http.Handler {
	if os.Getenv("BLADE_PA_LATENCY_FIXTURE") != "1" {
		return next
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		bytes := -1
		if strings.HasSuffix(r.URL.Path, "/turns") {
			counted := &latencyResponseBytes{ResponseWriter: w}
			next.ServeHTTP(counted, r)
			bytes = counted.bytes
		} else {
			next.ServeHTTP(w, r)
		}
		if r.URL.Path != "/socket.io/" {
			log.Printf("LATENCY_HTTP at_ms=%d path=%s request_id=%s from_entry_id=%s bytes=%d elapsed_ms=%.3f", start.UnixMilli(), r.URL.Path, r.URL.Query().Get("request_id"), r.URL.Query().Get("from_entry_id"), bytes, float64(time.Since(start).Microseconds())/1000)
		}
	})
}
