package server

import (
	"context"
	"database/sql"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/chatqueue"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"github.com/blade-hq/blade-agent/ba/internal/runner"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serviceauth"
	"github.com/redis/go-redis/v9"
)

// The Python test owns the public API and retained checkpoint callback. This
// fixture runs the actual Go maintenance writer/consumer against its database.
func TestCheckpointFixtureServer(t *testing.T) {
	workspace := os.Getenv("BLADE_CHECKPOINT_WORKSPACE")
	pythonURL := os.Getenv("BLADE_CHECKPOINT_PYTHON_URL")
	ready := os.Getenv("BLADE_CHECKPOINT_READY_FILE")
	if workspace == "" || pythonURL == "" || ready == "" {
		t.Skip("enabled by the cross-language checkout test")
	}
	database, err := sql.Open("sqlite", filepath.Join(workspace, ".sessions.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	consumer := NewRunnerConsumer(database, workspace, false)
	if err = consumer.EnsureSchema(context.Background()); err != nil {
		t.Fatal(err)
	}
	key, err := serviceauth.LoadOrCreate(workspace)
	if err != nil {
		t.Fatal(err)
	}
	redisServer := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: redisServer.Addr()})
	defer client.Close()
	writes := runner.HistoryWrites{Workspace: workspace, Queue: runner.Redis{Client: client}}
	maintenance := retainedRunnerMaintenance{Fallback: pythonURL, Key: key}
	internal := http.NewServeMux()
	RegisterRunnerHistoryHandlers(internal, writes, consumer, maintenance)
	registerRunnerStateHandler(internal, workspace, testRootMetadataReader(workspace), database, false)
	(&chatRuntime{business: queueBusiness{store: chatqueue.Store{DB: database}, workspace: workspace, control: func(ctx context.Context, sid string) (runnerControlState, error) {
		return readRunnerControlState(ctx, workspace, testRootMetadataReader(workspace), database, false, runnerStateRequest{SessionID: sid})
	}}, queue: writes.Queue}).registerInternal(internal)
	mux := http.NewServeMux()
	mux.Handle("/api/internal/runner/", runnerServiceAuth(key, internal))
	authClient, err := auth.NewClient("http://fixture.invalid", &http.Client{Transport: fixtureRoundTrip(func(r *http.Request) (*http.Response, error) {
		return &http.Response{StatusCode: 200, Header: http.Header{"Content-Type": []string{"application/json"}},
			Body: io.NopCloser(strings.NewReader(`{"user_id":"u"}`)), Request: r}, nil
	})}, time.Second)
	if err != nil {
		t.Fatal(err)
	}
	projector, _ := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{DisplayNameResolver: projections.DefaultToolDisplayName})
	})
	history, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	history.WithReadableSessionAuth(authClient, database)
	mux.Handle("GET /api/sessions/{session_id}/history", history.HistoryHandler())
	server := httptest.NewServer(mux)
	defer server.Close()
	if err = os.WriteFile(ready, []byte(server.URL), 0600); err != nil {
		t.Fatal(err)
	}
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func testRootMetadataReader(workspace string) func(context.Context, string) (sessions.History, error) {
	return func(_ context.Context, id string) (sessions.History, error) {
		return sessions.ReadRootMetadataAt(workspace, id)
	}
}
