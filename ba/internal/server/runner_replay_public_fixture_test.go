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
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/apprpc"
	dbconfig "github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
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
	spec := serverapi.RunSpec{SessionID: lookup.SessionID, UserID: lookup.UserID, Mode: "executing", SystemPrompt: "system", MaxTurns: 1, Provider: serverapi.Provider{Model: "fixture"}, Raw: raw}
	prepared := serverapi.PreparedRun{Spec: spec}
	if paWaitFixture() {
		paWaitSpec(&prepared.Spec, lookup)
		prepared.Atoms = serverapi.ApplicationAttachmentAtoms(lookup.Input)
	}
	return prepared, nil
}

type replayPublicModel struct {
	calls *atomic.Int32
	wait  func(context.Context) error
}

func (m replayPublicModel) Complete(ctx context.Context, req llm.Request, _ func(llm.DeltaEvent)) (llm.Message, error) {
	if m.calls != nil {
		m.calls.Add(1)
	}
	if m.wait != nil {
		if err := m.wait(ctx); err != nil {
			return llm.Message{}, err
		}
	}
	if paWaitFixture() {
		return paWaitModel(ctx, req), nil
	}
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
	dsn, err := dbconfig.SQLiteDSN(filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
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
	redisAddress := os.Getenv("BLADE_REPLAY_REDIS_ADDR")
	if redisAddress == "" {
		redisAddress = miniredis.RunT(t).Addr()
	}
	redisClient := redis.NewClient(&redis.Options{Addr: redisAddress})
	defer redisClient.Close()
	queue := runner.Redis{Client: redisClient}
	if err = queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
	mux := http.NewServeMux()
	maintenance := retainedRunnerMaintenance{Fallback: pythonURL, Key: key}
	RegisterRunnerHistoryHandlers(mux, writes, c, maintenance)
	RegisterRunnerReplayHandlers(mux, writes, maintenance, c)
	registerRunnerStateHandler(mux, workspace, testRootMetadataReader(workspace), db, false)
	(&chatRuntime{business: queueBusiness{store: chatqueue.Store{DB: db}, workspace: workspace, control: func(ctx context.Context, sid string) (runnerControlState, error) {
		return readRunnerControlState(ctx, workspace, testRootMetadataReader(workspace), db, false, runnerStateRequest{SessionID: sid})
	}}, queue: queue}).registerInternal(mux)
	api := httptest.NewServer(runnerServiceAuth(key, mux))
	defer api.Close()
	var modelCalls atomic.Int32
	var gateMu sync.Mutex
	var modelGate chan struct{}
	waitModel := func(ctx context.Context) error {
		gateMu.Lock()
		gate := modelGate
		gateMu.Unlock()
		if gate == nil {
			return nil
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-gate:
			return nil
		}
	}
	releaseModel := func() {
		gateMu.Lock()
		defer gateMu.Unlock()
		if modelGate != nil {
			close(modelGate)
			modelGate = nil
		}
	}
	defer releaseModel()
	engine := loop.Engine{NewTools: func(context.Context, serverapi.RunSpec, serverapi.Credential, map[string]string) (loop.Tool, error) {
		return replayPublicTools{}, nil
	}, Redis: queue, Workspace: workspace, RunnerID: "fixture", ServiceKey: key, UserLimit: 2, Model: replayPublicModel{calls: &modelCalls, wait: waitModel}, Server: replayPublicServer{}}
	public := http.NewServeMux()
	var paRPC *apprpc.Gateway
	if paWaitFixture() {
		paRPC = configurePAWait(t, ctx, db, workspace, &redis.Options{Addr: redisAddress}, public, &engine)
	}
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
	workers := []string{pythonURL}
	if raw := os.Getenv("BLADE_TOPOLOGY_WORKERS"); raw != "" {
		workers = strings.Split(raw, ",")
	}
	gateway, err := socketiogateway.New(ctx, &redis.Options{Addr: redisAddress}, workers, key, func(context.Context, *http.Request) (socketiogateway.Identity, error) {
		return socketiogateway.Identity{UserID: "u", Token: "fixture"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: workspace, SessionID: id}, db: db}
	}, runnerStreamAccess(sessions.NewReader(db, sessions.SQLite)), nil, &redis.Options{Addr: redisAddress})
	defer gateway.Close()
	if os.Getenv("BLADE_TOPOLOGY_WORKERS") != "" {
		query, e := serverapi.NewPool(workers, key)
		if e != nil {
			t.Fatal(e)
		}
		business := queueBusiness{store: chatqueue.Store{DB: db}, workspace: workspace, access: runnerStreamAccess(sessions.NewReader(db, sessions.SQLite)), broadcast: gateway.EmitRoom, reconcile: c.Consume, control: func(ctx context.Context, sid string) (runnerControlState, error) {
			return readRunnerControlState(ctx, workspace, testRootMetadataReader(workspace), db, false, runnerStateRequest{SessionID: sid})
		}}
		runtime := &chatRuntime{business: business, queue: queue, key: key, prepare: query.PrepareChatInput, history: func(ctx context.Context, sid string) (sessions.History, error) {
			return sessions.ReadRootMetadataAt(workspace, sid)
		}}
		handlers := runtime.handlers()
		for event, handler := range business.handlers() {
			handlers[event] = handler
		}
		gateway.ConfigureBusiness(handlers)
		dispatcher := &queueDispatcher{business: business, queue: queue, key: key, prepare: query.PrepareQueueInput, history: runtime.history}
		go func() {
			ticker := time.NewTicker(20 * time.Millisecond)
			defer ticker.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-ticker.C:
					if e := dispatcher.scan(ctx); e != nil && ctx.Err() == nil {
						t.Error(e)
					}
				}
			}
		}()
	}

	public.Handle("/socket.io/", gateway.Handler())
	if paRPC != nil {
		public.HandleFunc("POST /api/app-channels", gateway.ApplicationTicket)
		public.Handle("/api/app-channels/connect", gateway.ApplicationHandler(paRPC))
	}
	public.HandleFunc("POST /fixture/pause", func(w http.ResponseWriter, r *http.Request) {
		reason := "fixture-paused"
		snapshot, err := (chatqueue.Store{DB: db}).Pause(r.Context(), r.URL.Query().Get("session_id"), true, &reason, false)
		if err != nil {
			http.Error(w, err.Error(), 500)
			return
		}
		json.NewEncoder(w).Encode(snapshot)
	})
	public.HandleFunc("POST /fixture/hold", func(w http.ResponseWriter, r *http.Request) {
		gateMu.Lock()
		defer gateMu.Unlock()
		if modelGate == nil {
			modelGate = make(chan struct{})
		}
		w.WriteHeader(204)
	})
	public.HandleFunc("POST /fixture/release", func(w http.ResponseWriter, r *http.Request) { releaseModel(); w.WriteHeader(204) })
	public.HandleFunc("GET /fixture/facts", func(w http.ResponseWriter, r *http.Request) {
		history, e := sessions.ReadHistoryAt(workspace, r.URL.Query().Get("session_id"))
		if e != nil {
			http.Error(w, e.Error(), 500)
			return
		}
		lease, _ := queue.LeaseOwner(r.Context(), r.URL.Query().Get("session_id"))
		json.NewEncoder(w).Encode(map[string]any{"model_calls": modelCalls.Load(), "entries": history.Entries, "lease": lease})
	})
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
		_ = json.NewEncoder(w).Encode(map[string]any{"session_id": row.ID, "status": row.Status, "replay_state": row.ReplayState, "viewer_role": "owner"})
	})
	public.HandleFunc("GET /api/sessions/{session_id}/history", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("request_id") {
			handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
			if err != nil {
				t.Fatal(err)
			}
			handler.RequestEvidence(w, r)
			return
		}
		history, err := sessions.ReadHistoryAt(workspace, r.PathValue("session_id"))
		if err != nil {
			t.Fatal(err)
		}
		payload, err := listHistory(snapshotFromEntries(history.Entries))
		if err != nil {
			t.Fatal(err)
		}
		_ = json.NewEncoder(w).Encode(payload)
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
	data, _ := json.Marshal(map[string]string{"url": api.URL, "redis": redisAddress, "socket": transport.URL})
	if err = os.WriteFile(ready, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
	cancel()
	<-done
}
