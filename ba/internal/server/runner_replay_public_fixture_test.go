package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"io"
	"net/http"
	"net/http/httptest"
	"net/http/httputil"
	"net/url"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/redis/go-redis/v9"
)

type replayPublicServer struct{ manualStopServer }

func (replayPublicServer) PrepareRun(_ context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	raw, _ := json.Marshal(map[string]any{"session_id": lookup.SessionID, "user_id": lookup.UserID, "mode": "executing"})
	return serverapi.PreparedRun{Spec: serverapi.RunSpec{SessionID: lookup.SessionID, UserID: lookup.UserID, Mode: "executing", SystemPrompt: "system", MaxTurns: 1, Provider: serverapi.Provider{Model: "fixture"}, Raw: raw}}, nil
}

type replayPublicModel struct{}

func (replayPublicModel) Complete(context.Context, llm.Request, func(llm.DeltaEvent)) (llm.Message, error) {
	return llm.Message{Role: "assistant", Content: "ordinary answer"}, nil
}

type replayPublicTools struct{}

func (replayPublicTools) Call(context.Context, string, string, string, map[string]any) loop.ToolResult {
	panic("unexpected tool")
}
func (replayPublicTools) Close() error { return nil }

// Public Socket/REST requests in Python drive the actual replay writer, callback,
// Redis queue, ordinary Go loop and R5 projector. Only the model/tools are local.
func TestReplayPublicFixtureServer(t *testing.T) {
	workspace, pythonURL, ready := os.Getenv("BLADE_REPLAY_WORKSPACE"), os.Getenv("BLADE_REPLAY_PYTHON_URL"), os.Getenv("BLADE_REPLAY_READY")
	if workspace == "" || pythonURL == "" || ready == "" {
		t.Skip("public replay process fixture")
	}
	db, err := sql.Open("sqlite", filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	c := NewRunnerConsumer(db, workspace, false)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err = c.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	key, err := serviceauth.LoadOrCreate(workspace)
	if err != nil {
		t.Fatal(err)
	}
	mini := miniredis.RunT(t)
	redisClient := redis.NewClient(&redis.Options{Addr: mini.Addr()})
	defer redisClient.Close()
	queue := runner.Redis{Client: redisClient}
	if err = queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
	mux := http.NewServeMux()
	maintenance := routedRunnerMaintenance{DB: db, Fallback: pythonURL, Key: key}
	RegisterRunnerHistoryHandlers(mux, writes, c, maintenance)
	RegisterRunnerReplayHandlers(mux, writes, maintenance, c)
	registerRunnerStateHandler(mux, workspace, testRootMetadataReader(workspace), db, false)
	api := httptest.NewServer(runnerServiceAuth(key, mux))
	defer api.Close()
	engine := loop.Engine{NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}, Redis: queue, Workspace: workspace, RunnerID: "fixture", ServiceKey: key, UserLimit: 2, Model: replayPublicModel{}, Server: replayPublicServer{}}
	done := make(chan struct{})
	go func() {
		defer close(done)
		for ctx.Err() == nil {
			claims, e := queue.ClaimNew(ctx, "fixture", 1)
			if e != nil && ctx.Err() == nil {
				t.Error(e)
				return
			}
			for _, claim := range claims {
				if e = engine.Run(ctx, claim); e != nil {
					t.Error(e)
				}
				if e = c.Consume(ctx, claim.Request.SessionID); e != nil {
					t.Error(e)
				}
			}
			time.Sleep(5 * time.Millisecond)
		}
	}()
	gateway, err := socketiogateway.New(ctx, &redis.Options{Addr: mini.Addr()}, []string{pythonURL}, key, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "u", Token: "fixture"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: workspace, SessionID: id}, db: db}
	}, runnerStreamAccess(sessions.NewReader(db, sessions.SQLite)), nil, &redis.Options{Addr: mini.Addr()})
	defer gateway.Close()
	public := http.NewServeMux()
	public.Handle("/socket.io/", gateway.Handler())
	target, _ := url.Parse(pythonURL)
	public.Handle("/", httputil.NewSingleHostReverseProxy(target))
	factory, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	if err != nil {
		t.Fatal(err)
	}
	public.HandleFunc("GET /api/sessions/{session_id}", func(w http.ResponseWriter, r *http.Request) {
		row, err := sessions.NewReader(db, sessions.SQLite).Get(r.Context(), r.PathValue("session_id"))
		if err != nil || row == nil {
			http.Error(w, "missing", 404)
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"session_id": row.ID, "status": row.Status, "replay_state": row.ReplayState, "viewer_role": "owner", "runtime_type": "daemon"})
	})
	public.HandleFunc("GET /api/sessions/{session_id}/turns", func(w http.ResponseWriter, r *http.Request) {
		history, err := sessions.ReadHistoryAt(workspace, r.PathValue("session_id"))
		if err != nil {
			t.Fatal(err)
		}
		snapshot := snapshotFromEntries(history.Entries)
		snapshot.Subagents = history.Subagents
		turns, err := factory.ProjectHistorySnapshot(r.Context(), snapshot, true)
		if err != nil {
			t.Fatal(err)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"turns": turns, "has_more": false})
	})
	transport := httptest.NewServer(public)
	defer transport.Close()
	data, _ := json.Marshal(map[string]string{"url": api.URL, "redis": mini.Addr(), "socket": transport.URL})
	if err = os.WriteFile(ready, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
	cancel()
	<-done
}
