package loop

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/compaction"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/plan"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/server"
)

type payloadFixtureSource struct{ strictImageServer }

func (s payloadFixtureSource) GetCredential(ctx context.Context, lookup serverapi.Lookup) (serverapi.Credential, error) {
	result, err := s.strictImageServer.GetCredential(ctx, lookup)
	result.LLMAPIKey = "provider-secret"
	return result, err
}

type payloadFixturePlan struct{ mu sync.Mutex }

func (p *payloadFixturePlan) PlanMutex() *sync.Mutex { return &p.mu }
func (p *payloadFixturePlan) ReadPlan(context.Context) ([]byte, error) {
	return []byte("title: T\nobjective: O\nsteps:\n- id: '1'\n  label: L\n"), nil
}
func (p *payloadFixturePlan) WritePlan(context.Context, []byte) error { return nil }

type payloadAuthTransport func(*http.Request) (*http.Response, error)

func (f payloadAuthTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// Runs real root/child/plan/compaction HTTP calls and reports them to Python's
// actual store. The Python process also reads the real public media handler.
func TestPayloadObservationFixture(t *testing.T) {
	workspace, apiURL, ready := os.Getenv("BLADE_PAYLOAD_WORKSPACE"), os.Getenv("BLADE_PAYLOAD_API"), os.Getenv("BLADE_PAYLOAD_READY")
	if workspace == "" || apiURL == "" || ready == "" {
		t.Skip("enabled by the payload process test")
	}
	var total, roots, children atomic.Int32
	cancelled := make(chan struct{})
	endpoint := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		total.Add(1)
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Error(err)
			return
		}
		if body["model"] == "http-error" {
			http.Error(w, "bad provider-secret custom-token-marker prefixed-token-marker", 400)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		usage := map[string]any{"prompt_tokens": 10, "completion_tokens": 2, "prompt_tokens_details": map[string]any{"cached_tokens": 3}}
		write := func(delta map[string]any, finish string) {
			raw, _ := json.Marshal(map[string]any{"choices": []any{map[string]any{"delta": delta, "finish_reason": finish}}, "usage": usage})
			fmt.Fprintf(w, "data: %s\n\n", raw)
			w.(http.Flusher).Flush()
		}
		if body["model"] == "sse-error" {
			write(map[string]any{"content": "partial"}, "")
			fmt.Fprint(w, "data: {\"error\":{\"message\":\"bad provider-secret custom-token-marker prefixed-token-marker\"}}\n\n")
			return
		}
		if body["model"] == "cancel" {
			write(map[string]any{"content": "partial"}, "")
			close(cancelled)
			<-r.Context().Done()
			return
		}
		delta := map[string]any{"content": "完成"}
		finish := "stop"
		tool := func(id, name, args string) {
			delta = map[string]any{"tool_calls": []any{map[string]any{"index": 0, "id": id, "type": "function", "function": map[string]any{"name": name, "arguments": args}}}}
			finish = "tool_calls"
		}
		switch r.Header.Get("X-Eval-Call-Role") {
		case "compaction":
			delta["content"] = "## 用户目标\n完成整理"
		case "meta:plan":
			tool("plan", "update_plan_status", `{"updates":[]}`)
		default:
			if r.Header.Get("X-Eval-Agent-Kind") == "fork" {
				if children.Add(1) == 1 {
					tool("read", "Read", `{}`)
				}
			} else {
				switch roots.Add(1) {
				case 1:
					http.Error(w, "temporary provider-secret", 503)
					return
				case 2:
					tool("child", "Agent", `{"description":"inspect","prompt":"inspect image"}`)
				}
			}
		}
		write(delta, finish)
		fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer endpoint.Close()
	key, err := serviceauth.LoadOrCreate(workspace)
	if err != nil {
		t.Fatal(err)
	}
	api, err := serverapi.New(apiURL, key)
	if err != nil {
		t.Fatal(err)
	}
	api.EnablePluginGateway(apiURL)
	model := llm.New()
	model.Observe = api.RecordLLMAttempt
	engine, queue, _, _ := childRunFixture(t, false)
	engine.Workspace = workspace
	engine.Model = model
	source := payloadFixtureSource{strictImageServer{childServer: engine.Server.(childServer), url: endpoint.URL}}
	source.spec.Provider.SupportsVision = true
	engine.Server = source
	asset, err := sessions.PrepareRunnerImage(workspace, "s1", imageFilterPNG("payload"))
	if err != nil {
		t.Fatal(err)
	}
	engine.NewTools = func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (Tool, error) {
		return &strictImageTool{url: "/api/sessions/s1/media/" + asset.AssetID}, nil
	}
	claim := claimChildRun(t, queue, runner.RunRequest{SessionID: "s1", UserID: "alice", RunID: "payload-run", Kind: "start", Input: &runner.ChatInput{Message: json.RawMessage(`"start"`)}})
	if err := engine.Run(context.Background(), claim); err != nil {
		t.Fatal(err)
	}
	ctx := llm.WithCallIdentity(context.Background(), llm.CallIdentity{SessionID: "s1", UserID: "alice", RunID: "payload-run", LoopName: "root", Source: "ui", CallRole: "main"})
	credential, _ := source.GetCredential(ctx, serverapi.Lookup{})
	credential.PlanLLMAPIBase = endpoint.URL
	_, err = plan.Review(ctx, &payloadFixturePlan{}, model, serverapi.RunSpec{Mode: "executing", PlanProgressProvider: serverapi.Provider{Model: "plan"}}, credential, nil)
	if err != nil {
		t.Fatal(err)
	}
	writer, err := sessions.OpenWriter(workspace, "s1", nil)
	if err != nil {
		t.Fatal(err)
	}
	history, _ := sessions.ReadRootHistoryAt(workspace, "s1")
	tip := history.ActiveBranch
	for i, role := range []string{"user", "assistant", "user", "assistant"} {
		id := fmt.Sprintf("archive-%d", i)
		raw, _ := json.Marshal(map[string]any{"role": role, "content": strings.Repeat("long history ", 1000)})
		entry, err := writer.Append(ctx, sessions.Entry{Kind: "message", ID: id, ParentID: tip, LoopName: "root", Message: raw})
		if err != nil {
			t.Fatal(err)
		}
		tip = entry.ID
	}
	// This fixture checks attempt persistence; budget splitting is covered by
	// compaction tests and would make the number of observed attempts vary.
	_, err = compaction.Run(ctx, workspace, "s1", tip, "manual", serverapi.RunSpec{Provider: serverapi.Provider{Model: "compact", ContextWindow: 128000}, CompactionRatio: .5, ArtifactsDir: filepath.Join(workspace, "artifacts")}, credential, model, writer, runner.Redis{})
	writer.Close()
	if err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"http-error", "sse-error", "cancel"} {
		identity := llm.CallIdentityFromContext(ctx)
		identity.LoopName = name
		requestCtx := llm.WithCallIdentity(ctx, identity)
		if name == "cancel" {
			var cancel context.CancelFunc
			requestCtx, cancel = context.WithCancel(requestCtx)
			defer cancel()
			go func() { <-cancelled; cancel() }()
		}
		if _, err := model.Complete(requestCtx, llm.Request{URL: endpoint.URL, APIKey: "provider-secret", Headers: map[string]string{"api-key": "custom-token-marker", "X-Custom-Auth": "Token prefixed-token-marker"}, Model: name, Messages: []any{map[string]any{"role": "user", "content": "failure fixture"}}}, nil); err == nil {
			t.Fatalf("%s succeeded", name)
		}
	}
	database, err := sql.Open("sqlite", filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	authClient, err := auth.NewClient("http://fixture.invalid", &http.Client{Transport: payloadAuthTransport(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}}, Body: io.NopCloser(strings.NewReader(`{"user_id":"alice"}`)), Request: r}, nil
	})}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	projector, _ := server.NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	handler, err := server.NewHistoryHandler(server.NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithReadableSessionAuth(authClient, database)
	mux := http.NewServeMux()
	mux.Handle("GET /api/sessions/{session_id}/media/{asset_id}", handler.ImagesHandler(workspace))
	media := httptest.NewServer(mux)
	defer media.Close()
	result, _ := json.Marshal(map[string]any{"requests": total.Load(), "media_url": media.URL, "asset_id": asset.AssetID})
	if err := os.WriteFile(ready, result, 0600); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}
