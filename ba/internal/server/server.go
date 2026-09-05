package server

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"os/signal"
	"regexp"
	"strings"
	"syscall"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/config"
	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
)

type notFound struct {
	Error string `json:"error"`
}

// routes is the single source of truth for Go-owned paths. Each migration adds
// a route here and gets both dispatch and nginx configuration from this list.
// Dynamic segments use the {name} spelling understood by routeMatch. The
// history slice intentionally owns GET only: writes and unrelated methods stay
// on Python during the incremental cut-over.
type route struct {
	path    string // Go ServeMux-style path; segments in braces are variables.
	methods []string
	handler http.Handler
}

var routes = []route{
	{path: "/api/sessions/extra_info/by_task/{task_id}", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/upset_extra_info", methods: []string{http.MethodPost}},
	{path: "/api/sessions/{session_id}/extra_info", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/messages", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/turns", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/history", methods: []string{http.MethodGet}},
}

func routeMatch(pattern, path string) (map[string]string, bool) {
	patternParts := splitPath(pattern)
	pathParts := splitPath(path)
	if len(patternParts) != len(pathParts) {
		return nil, false
	}
	values := make(map[string]string)
	for i, part := range patternParts {
		if strings.HasPrefix(part, "{") && strings.HasSuffix(part, "}") {
			name := strings.TrimSuffix(strings.TrimPrefix(part, "{"), "}")
			if name == "" || strings.Contains(name, "{") || strings.Contains(name, "}") {
				return nil, false
			}
			values[name] = pathParts[i]
			continue
		}
		if part != pathParts[i] {
			return nil, false
		}
	}
	return values, true
}

func splitPath(path string) []string {
	trimmed := path
	if strings.HasPrefix(trimmed, "/") {
		trimmed = trimmed[1:]
	}
	if strings.HasSuffix(trimmed, "/") {
		trimmed = trimmed[:len(trimmed)-1]
	}
	if trimmed == "" {
		return nil
	}
	return strings.Split(trimmed, "/")
}

func ownsRoute(r *http.Request) bool {
	for _, candidate := range routes {
		if _, ok := routeMatch(candidate.path, r.URL.Path); !ok {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				return true
			}
		}
	}
	return false
}

// routeForPath reports whether path belongs to a Go-owned endpoint regardless
// of the request method.  FastAPI's default redirect_slashes behavior applies
// before method dispatch, so a trailing slash must be canonicalized even for a
// method that will eventually receive a 405 response.
func routeForPath(path string) bool {
	for _, candidate := range routes {
		if _, ok := routeMatch(candidate.path, path); ok {
			return true
		}
	}
	return false
}

func redirectTrailingSlash(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path == "/" || !strings.HasSuffix(r.URL.Path, "/") {
		return false
	}
	canonical := strings.TrimSuffix(r.URL.Path, "/")
	if !routeForPath(canonical) {
		return false
	}
	target := *r.URL
	target.Path = canonical
	// RawPath can otherwise preserve the slash and make net/http emit a
	// non-canonical Location for escaped path segments.
	target.RawPath = ""
	http.Redirect(w, r, target.String(), http.StatusTemporaryRedirect)
	return true
}

func goHandler(r *http.Request) http.Handler {
	for _, candidate := range routes {
		values, ok := routeMatch(candidate.path, r.URL.Path)
		if !ok {
			continue
		}
		for _, method := range candidate.methods {
			if method == r.Method {
				if candidate.handler == nil {
					return nil
				}
				for name, value := range values {
					r.SetPathValue(name, value)
				}
				return candidate.handler
			}
		}
	}
	return nil
}

func router(fallback *httputil.ReverseProxy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if redirectTrailingSlash(w, r) {
			return
		}
		if fallback != nil && !ownsRoute(r) {
			fallback.ServeHTTP(w, r)
			return
		}
		if handler := goHandler(r); handler != nil {
			handler.ServeHTTP(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusNotFound)
		_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
	})
}

func Run(args []string) error {
	fs := flag.NewFlagSet("ba serve", flag.ContinueOnError)
	listen := fs.String("listen", "127.0.0.1:18021", "listen address")
	fallbackURL := fs.String("dev-fallback", "", "development-only upstream URL")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *listen == "" {
		return errors.New("--listen must not be empty")
	}
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM, syscall.SIGQUIT)
	defer stop()
	configuration, err := config.Load()
	if err != nil {
		return fmt.Errorf("load configuration: %w", err)
	}
	database, err := db.Open(ctx, db.Options{Workspace: configuration.Workspace, DatabaseURL: configuration.DatabaseURL})
	if err != nil {
		return fmt.Errorf("open database %s: %w", db.RedactURL(configuration.DatabaseURL), err)
	}
	defer database.Close()
	pythonPort := os.Getenv("BLADE_AGENT_INTERNAL_PORT")
	if pythonPort == "" {
		pythonPort = "18020"
	}
	// In local development the fallback may point at a non-default Python
	// address.  Authentication must be delegated to that same upstream;
	// otherwise a request can be proxied to one process while its identity is
	// checked against another.
	fallback, authBaseURL, err := fallbackTarget(*fallbackURL, pythonPort)
	if err != nil {
		return err
	}
	authClient, err := auth.NewClient(authBaseURL, nil, 0)
	if err != nil {
		return fmt.Errorf("configure auth delegation: %w", err)
	}
	driver := sessions.SQLite
	if strings.HasPrefix(configuration.DatabaseURL, "postgres") {
		driver = sessions.PostgreSQL
	}
	extraInfoHandler := NewSessionExtraInfoHandler(database, driver, authClient)
	sessionReader := sessions.NewReader(database, driver)
	versionResolver, err := newSessionVersionPathResolver(sessionReader, configuration.Workspace)
	if err != nil {
		return fmt.Errorf("configure history version resolver: %w", err)
	}
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{
			DisplayNameResolver: projections.DefaultToolDisplayName,
		})
	})
	if err != nil {
		return fmt.Errorf("configure history projection: %w", err)
	}
	historyHandler, err := NewHistoryHandler(
		NewFileHistoryLoader(configuration.Workspace).
			WithVersionPathResolver(versionResolver.Resolve).
			WithSessionIndex(sessionReader),
		projector,
	)
	if err != nil {
		return fmt.Errorf("configure history handler: %w", err)
	}
	historyHandler.WithReadableSessionAuth(authClient, database)
	for i := range routes {
		switch routes[i].path {
		case extraInfoByTaskPath, extraInfoPostPath, extraInfoGetPath:
			routes[i].handler = extraInfoHandler
		case "/api/sessions/{session_id}/messages":
			routes[i].handler = historyHandler.MessagesHandler()
		case "/api/sessions/{session_id}/turns":
			routes[i].handler = historyHandler.TurnsHandler()
		case "/api/sessions/{session_id}/history":
			routes[i].handler = historyHandler.HistoryHandler()
		}
	}
	srv := &http.Server{Addr: *listen, Handler: router(fallback), ReadHeaderTimeout: 10 * time.Second}
	errCh := make(chan error, 1)
	go func() { errCh <- srv.ListenAndServe() }()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		return srv.Shutdown(shutdownCtx)
	case err := <-errCh:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

func fallbackTarget(raw, pythonPort string) (*httputil.ReverseProxy, string, error) {
	defaultURL := "http://127.0.0.1:" + pythonPort
	if raw == "" {
		return nil, defaultURL, nil
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, "", fmt.Errorf("invalid --dev-fallback URL: %q", raw)
	}
	// Authentication is exposed at the Python app root, independent of any
	// path/query/fragment supplied for the reverse-proxy target.
	authBase := u.Scheme + "://" + u.Host
	return httputil.NewSingleHostReverseProxy(u), authBase, nil
}

func GenerateRoutes(args []string) error {
	fs := flag.NewFlagSet("ba routes", flag.ContinueOnError)
	nginx := fs.Bool("nginx", false, "emit nginx route include")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if !*nginx {
		return errors.New("only --nginx is supported")
	}
	for _, route := range routes {
		location, err := nginxLocation(route.path)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(os.Stdout, "%s {\n", location); err != nil {
			return err
		}
		for _, method := range route.methods {
			if _, err := fmt.Fprintf(os.Stdout, "    if ($request_method = %s) { proxy_pass http://blade_agent_go; }\n", method); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintln(os.Stdout, "    proxy_pass http://blade_agent_uvicorn; include /etc/nginx/blade-agent-proxy.conf;\n}"); err != nil {
			return err
		}
	}
	return nil
}

func nginxLocation(pattern string) (string, error) {
	parts := splitPath(pattern)
	if len(parts) == 0 {
		return "location = /", nil
	}
	var b strings.Builder
	b.WriteString("location ~ ^/")
	for i, part := range parts {
		if i > 0 {
			b.WriteByte('/')
		}
		if strings.HasPrefix(part, "{") && strings.HasSuffix(part, "}") {
			b.WriteString("[^/]+")
			continue
		}
		if strings.ContainsAny(part, `\\.^$*+?()[{|`) {
			return "", fmt.Errorf("invalid route segment %q", part)
		}
		b.WriteString(regexp.QuoteMeta(part))
	}
	// Match FastAPI's redirect-slashes behavior in the outer nginx layer too;
	// the Go handler receives the slash form and emits the canonical 307.
	b.WriteString("/?$")
	return b.String(), nil
}
