package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"github.com/blade-hq/blade-agent/ba/internal/host/memory"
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
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	dbconfig "github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/actiongate"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessionmcp"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/llm"
	"github.com/blade-hq/blade-agent/ba/internal/runner/loop"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/blade-hq/blade-agent/ba/internal/runnerstream"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	bladeauth "github.com/blade-hq/blade-oauth/sdk/go"
	"github.com/redis/go-redis/v9"
)

type replayPublicServer struct {
	manualStopServer
	application *serverapi.Client
	maintenance retainedRunnerMaintenance
}

func (replayPublicServer) PrepareRun(_ context.Context, lookup serverapi.Lookup) (serverapi.PreparedRun, error) {
	input := map[string]any{}
	_ = json.Unmarshal(lookup.Input, &input)
	input["session_id"], input["user_id"], input["mode"] = lookup.SessionID, lookup.UserID, "executing"
	if mode, ok := input["mode_override"].(string); ok && mode != "" {
		input["mode"] = mode
	}
	raw, _ := json.Marshal(input)
	spec := serverapi.RunSpec{SessionID: lookup.SessionID, UserID: lookup.UserID, Mode: "executing", SystemPrompt: "system", MaxTurns: 1, Provider: serverapi.Provider{Model: "fixture"}, Raw: raw}
	_ = json.Unmarshal(raw, &spec)
	prepared := serverapi.PreparedRun{Spec: spec, Atoms: serverapi.ApplicationAttachmentAtoms(lookup.Input)}
	if paWaitFixture() {
		paWaitSpec(&prepared.Spec, lookup)
	}
	return prepared, nil
}

func (s replayPublicServer) ApplicationAtoms(ctx context.Context, lookup serverapi.Lookup, run string) ([]serverapi.Atom, error) {
	if s.application == nil {
		return nil, nil
	}
	return s.application.ApplicationAtoms(ctx, lookup, run)
}

func (s replayPublicServer) SessionMaintenance(ctx context.Context, input, output any) error {
	return s.maintenance.SessionMaintenance(ctx, input, output)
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
	if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
		go warmRunnerMemory()
	}
	dsn, err := dbconfig.SQLiteDSN(filepath.Join(workspace, ".sessions.db"))
	pg := os.Getenv("BLADE_TEST_POSTGRES_URL") != ""
	databaseDriver, readDriver := "sqlite", sessions.SQLite
	if pg {
		dsn = os.Getenv("BLADE_TEST_POSTGRES_URL")
		databaseDriver = "pgx"
		readDriver = sessions.PostgreSQL
	}
	if err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open(databaseDriver, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	db.SetMaxOpenConns(1)
	c := WithRunnerQueueSettlement(NewRunnerConsumer(db, workspace, pg))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err = c.EnsureSchema(ctx); err != nil {
		t.Fatal(err)
	}
	if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
		// The imported history is a workload snapshot of an already-consumed
		// session. Seed its rebuildable cursor at that exact local file boundary;
		// measured inputs still pass through the real consumer and finalizer.
		entries, offset, line, identity, err := sessions.ReadRootMetadataEntriesAfterAt(workspace, "pa-wait01", 0, 0, "")
		if err != nil {
			t.Fatal(err)
		}
		var seq uint64
		if len(entries) > 0 {
			seq = entries[len(entries)-1].LogSeq
		}
		if _, err := db.ExecContext(ctx, `INSERT INTO session_event_progress(session_id,log_seq,byte_offset,physical_line,file_id,consumed_at) VALUES($1,$2,$3,$4,$5,$6)`, "pa-wait01", seq, offset, line, identity, time.Now().UTC().Format(time.RFC3339Nano)); err != nil {
			t.Fatal(err)
		}
	}

	key, err := serviceauth.LoadOrCreate(workspace)
	if err != nil {
		t.Fatal(err)
	}
	redisEndpoint := os.Getenv("BLADE_TEST_REDIS_URL")
	var redisOptions *redis.Options
	if redisEndpoint == "" {
		mini := miniredis.RunT(t)
		redisEndpoint = "redis://" + mini.Addr()
	}
	redisOptions, err = redis.ParseURL(redisEndpoint)
	if err != nil {
		t.Fatal("invalid isolated test Redis URL")
	}
	redisClient := redis.NewClient(redisOptions)
	defer redisClient.Close()
	queue := runner.Redis{Client: redisClient}
	if err = queue.Init(ctx); err != nil {
		t.Fatal(err)
	}
	writes := runner.HistoryWrites{Workspace: workspace, Queue: queue}
	mux := http.NewServeMux()
	maintenance := retainedRunnerMaintenance{Fallback: pythonURL, Key: key}
	RegisterRunnerHistoryHandlers(mux, writes, c, maintenance)
	driver := sessions.SQLite
	if pg {
		driver = sessions.PostgreSQL
	}
	registerRunnerReplay(mux, db, pg, sessions.NewReader(db, driver), workspace, nil)
	api := httptest.NewServer(runnerServiceAuth(key, mux))
	defer api.Close()
	replayClient, err := serverapi.NewGateway(api.URL, key)
	if err != nil {
		t.Fatal(err)
	}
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
	}, Redis: queue, Replay: replayClient, Workspace: workspace, RunnerID: "fixture", ServiceKey: key, UserLimit: 2, Model: replayPublicModel{calls: &modelCalls, wait: waitModel}, Server: replayPublicServer{maintenance: maintenance}}
	public := http.NewServeMux()
	replayHandler := NewSessionHandler(db, nil, workspace).replayHandler(db, pg, nil)
	for _, pattern := range []string{"POST /api/sessions/{session_id}/replay", "PATCH /api/sessions/{session_id}/replay"} {
		public.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			replayHandler.ServeHTTP(w, r.WithContext(auth.WithUserIdentityForTest(r.Context(), "u", "")))
		})
	}
	continuity := os.Getenv("BLADE_PA_CONTINUITY_FIXTURE") == "1"
	var actions *actiongate.Store
	if continuity {
		actions = &actiongate.Store{DB: db, Postgres: pg}
		token, err := serviceauth.SealCredential(key, "backend", "fixture", time.Now().Add(time.Hour))
		if err != nil {
			t.Fatal(err)
		}
		public.HandleFunc("GET /fixture/pa-credential", func(w http.ResponseWriter, _ *http.Request) {
			writeJSON(w, 200, map[string]string{"token": token})
		})
		public.Handle(actionBindingsPath, &actionOriginHandler{store: actions, key: key, identity: func(context.Context, *http.Request) (string, *bladeauth.Claims, error) {
			return "u", nil, nil
		}})
	}
	var paRPC *apprpc.Gateway
	if paWaitFixture() {
		application, err := serverapi.NewGateway(api.URL, key)
		if err != nil {
			t.Fatal(err)
		}
		engine.Server = replayPublicServer{application: application, maintenance: maintenance}
		paRPC = configurePAWait(t, ctx, db, workspace, redisOptions, public, &engine, pg)
		registerRunnerApplicationContext(mux, &sessionmcp.Store{DB: db, Postgres: pg, Workspace: workspace}, paRPC)
		mux.Handle("/api/internal/session-mcp/", sessionmcp.DiscoveryHandler(appToolConnector(paRPC, sessionmcp.HTTPConnector)))
		if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
			queries, err := serverapi.NewPool([]string{pythonURL}, key)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := registerRunnerPythonQueries(mux, queries, pythonURL, nil); err != nil {
				t.Fatal(err)
			}
			registerRunnerMemory(mux, memory.NewStore(db, pg))
			configurePALatency(t, public, &engine, api.URL, key, db)
		}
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
	gateway, err := socketiogateway.New(ctx, redisOptions, workers, key, func(_ context.Context, r *http.Request) (socketiogateway.Identity, error) {
		if continuity {
			token := auth.SelectCredential(r, "", true).Token
			return socketiogateway.Identity{UserID: "u", Token: token, TrustedOwner: token == "fixture-web-owner"}, nil
		}
		return socketiogateway.Identity{UserID: "u", Token: "fixture"}, nil
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	gateway.ConfigureSession(func(id string) runnerstream.Source {
		return &runnerStreamSource{reader: RunnerLogReader{Workspace: workspace, SessionID: id}, db: db, postgres: pg}
	}, runnerStreamAccess(sessions.NewReader(db, readDriver)), redisOptions)
	defer gateway.Close()
	{
		query, e := serverapi.NewPool(workers, key)
		if e != nil {
			t.Fatal(e)
		}
		readRoot := func(ctx context.Context, sid string) (sessions.History, error) {
			if os.Getenv("BLADE_PA_LATENCY_FIXTURE") != "1" {
				return sessions.ReadRootMetadataAt(workspace, sid)
			}
			value, err := gateway.QuerySession(ctx, sid, func(source runnerstream.Source) (any, bool, error) {
				return source.(*runnerStreamSource).RootMetadata()
			})
			if err != nil {
				return sessions.History{}, err
			}
			return value.(sessions.History), nil
		}
		business := queueBusiness{command: func(ctx context.Context, sid string, command runner.Command) error {
			_, err := queue.SendCommand(ctx, sid, command)
			return err
		}, store: chatqueue.Store{DB: db, Postgres: pg}, workspace: workspace, access: runnerStreamAccess(sessions.NewReader(db, readDriver)), broadcast: gateway.EmitRoom, reconcile: c.Consume, control: func(ctx context.Context, sid string) (runnerControlState, error) {
			return readRunnerControlState(ctx, workspace, readRoot, db, pg, runnerStateRequest{SessionID: sid})
		}}
		if continuity {
			business.store.OnPrepared = confirmPreparedOrigin(actions)
			business.backendToken = func(token string) bool { return backendToken(key, token) }
		}

		if paWaitFixture() && os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
			catalogueStore, err := modelcatalog.NewStore(ctx, db, pg)
			if err != nil {
				t.Fatal(err)
			}
			var offline atomic.Bool
			upstream := modelsUpstream(query)
			catalogue := modelcatalog.NewService(catalogueStore, func(ctx context.Context, scope modelcatalog.Scope) (string, error) {
				if offline.Load() {
					return "", context.DeadlineExceeded
				}
				return upstream(ctx, scope)
			})
			catalogue.Start()
			defer catalogue.Close()
			config := NewRuntimeConfigHandler(userprefs.NewStore(db, pg), catalogue, nil)
			business.validateModel = config.inputModelValidator(sessions.NewReader(db, readDriver))
			public.Handle("GET /api/config/models", config.ModelsHandler())
			public.HandleFunc("POST /fixture/model-catalogue", func(w http.ResponseWriter, r *http.Request) {
				var input struct {
					Offline bool `json:"offline"`
				}
				if json.NewDecoder(r.Body).Decode(&input) != nil {
					http.Error(w, "invalid fixture catalogue", 400)
					return
				}
				offline.Store(input.Offline)
				if _, err := db.ExecContext(r.Context(), "DELETE FROM model_catalog_cache"); err != nil {
					http.Error(w, err.Error(), 500)
					return
				}
				w.WriteHeader(204)
			})
		}
		if os.Getenv("BLADE_PA_CREATE_FIXTURE") == "1" {
			registerPublicSessionCreationFixture(t, ctx, db, pg, workspace, public, query, gateway, queue)
		}
		if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
			business.notify = func(ctx context.Context, sid string) error {
				return queue.Client.Publish(ctx, "runner:queue-pending", sid).Err()
			}
			business.command = func(ctx context.Context, sid string, command runner.Command) error {
				_, err := queue.SendCommand(ctx, sid, command)
				return err
			}
			business.controlHistory = func(ctx context.Context, sid string, history sessions.History) (runnerControlState, error) {
				return readRunnerControlState(ctx, workspace, func(context.Context, string) (sessions.History, error) { return history, nil }, db, pg, runnerStateRequest{SessionID: sid})
			}
		}
		runtime := &chatRuntime{business: business, queue: queue, key: key, prepare: query.PrepareChatInput, selectModelInput: query.SelectModel, history: readRoot}
		// Match server.go: state/subscribe and chat control use this same
		// actor-owned root reader, not a second full-file fixture loader.
		registerRunnerStateHandler(mux, workspace, readRoot, db, pg)
		runtime.registerInternal(mux)
		handlers := runtime.handlers()
		for event, handler := range business.handlers() {
			handlers[event] = handler
		}
		gateway.ConfigureBusiness(handlers)
		dispatcher := &queueDispatcher{business: business, queue: queue, key: key, prepare: query.PrepareQueueInput, history: runtime.history}
		go func() {
			if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
				_ = dispatcher.run(ctx)
				return
			}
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
		snapshot, err := (chatqueue.Store{DB: db, Postgres: pg}).Pause(r.Context(), r.URL.Query().Get("session_id"), true, &reason, false)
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
		row, err := sessions.NewReader(db, readDriver).Get(r.Context(), r.PathValue("session_id"))
		if err != nil || row == nil {
			http.Error(w, "missing", 404)
			return
		}
		if os.Getenv("BLADE_PA_CREATE_FIXTURE") == "1" {
			detail := SessionHandler{workspace: workspace}
			writeJSON(w, http.StatusOK, detail.sessionPayload(*row, derefString(row.UserID), true, "", nil))
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"session_id": row.ID, "status": row.Status, "replay_state": row.ReplayState, "viewer_role": "owner", "chat_group_id": row.ChatGroupID, "runtime_kind": row.RuntimeKind})
	})
	historyLoader := NewFileHistoryLoader(workspace)
	if paWaitFixture() {
		historyLoader.Projection = sessions.NewHistoryProjection(db)
	}
	public.HandleFunc("GET /api/sessions/{session_id}/history", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("request_id") {
			handler, err := NewHistoryHandler(historyLoader, nil)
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
		if os.Getenv("BLADE_PA_LATENCY_FIXTURE") == "1" {
			handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), factory)
			if err != nil {
				t.Fatal(err)
			}
			handler.useStreamTurns(gateway)
			handler.Turns(w, r)
			return
		}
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
	transport := httptest.NewServer(latencyHTTPHandler(public))
	defer transport.Close()
	data, _ := json.Marshal(map[string]string{"url": api.URL, "redis": redisEndpoint, "socket": transport.URL})
	if err = os.WriteFile(ready, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
	cancel()
	<-done
}
