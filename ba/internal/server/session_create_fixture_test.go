package server

import (
	"context"
	"database/sql"
	"net/http"
	"os"
	"sync/atomic"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/modelcatalog"
	"github.com/blade-hq/blade-agent/ba/internal/host/userprefs"
	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
	"github.com/blade-hq/blade-agent/ba/internal/socketiogateway"
	"github.com/blade-hq/blade-agent/ba/internal/userhome"
)

type sessionCreateFixtureAuth struct{}

func (sessionCreateFixtureAuth) ResolveUserID(_ context.Context, r *http.Request, _ bool) (string, error) {
	if r.Header.Get("Authorization") == "" {
		return "", auth.ErrUnauthorized
	}
	if user := r.Header.Get("X-Fixture-User"); user != "" {
		return user, nil
	}
	return "u", nil
}

func registerPublicSessionCreationFixture(
	t *testing.T, ctx context.Context, db *sql.DB, pg bool, workspace string,
	mux *http.ServeMux, python *serverapi.Client, gateway *socketiogateway.Gateway, activity interface {
		ActiveSessions(context.Context, []string) (map[string]bool, error)
	},
) {
	t.Helper()
	repo, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	catalogStore, err := modelcatalog.NewStore(ctx, db, pg)
	if err != nil {
		t.Fatal(err)
	}
	var refreshes atomic.Int64
	load := modelsUpstream(python)
	catalog := modelcatalog.NewService(catalogStore, func(ctx context.Context, scope modelcatalog.Scope) (string, error) {
		refreshes.Add(1)
		return load(ctx, scope)
	})
	identity := auth.NewClient(sessionCreateFixtureAuth{})
	homes, err := userhome.New(userhome.Options{Workspace: workspace})
	if err != nil {
		t.Fatal(err)
	}
	plugins, err := loadCreateBuiltinPlugins(repo)
	if err != nil {
		t.Fatal(err)
	}
	handler := &createSessionHandler{
		auth: identity, store: &createSessionStore{db: db, postgres: pg, workspace: workspace, activity: activity},
		sessions: NewSessionHandler(db, identity, workspace), models: NewRuntimeConfigHandler(userprefs.NewStore(db, pg), catalog, identity),
		homes: homes, python: python, builtinPlugins: plugins, repo: repo, broadcast: gateway.EmitRoom,
	}
	mux.Handle("POST /api/sessions", handler)
	mux.HandleFunc("GET /fixture/session-create-counts", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, map[string]int64{"model_refresh": refreshes.Load()})
	})
}
