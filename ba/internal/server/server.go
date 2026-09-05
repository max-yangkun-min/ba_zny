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
	"sort"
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
	name           string
	path           string // Go ServeMux-style path; segments in braces are variables.
	methods        []string
	handler        http.Handler
	excludedValues map[string]map[string]struct{}
	queryFallback  bool
}

var routes = []route{
	{
		name:    "sessions_extra_info_by_task",
		path:    "/api/sessions/extra_info/by_task/{task_id}",
		methods: []string{http.MethodGet},
	},
	{
		name:    "sessions_extra_info_upsert",
		path:    "/api/sessions/{session_id}/upset_extra_info",
		methods: []string{http.MethodPost},
	},
	{
		name:    "sessions_extra_info",
		path:    "/api/sessions/{session_id}/extra_info",
		methods: []string{http.MethodGet},
	},
	{
		name:          "sessions_list",
		path:          sessionListPath,
		methods:       []string{http.MethodGet},
		queryFallback: true,
	},
	{
		name:    "sessions_detail",
		path:    sessionDetailPath,
		methods: []string{http.MethodGet},
		excludedValues: map[string]map[string]struct{}{
			"session_id": {
				"console":         {},
				"with-skill-data": {},
			},
		},
	},
	{path: "/api/sessions/{session_id}/messages", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/turns", methods: []string{http.MethodGet}},
	{path: "/api/sessions/{session_id}/history", methods: []string{http.MethodGet}},
	{path: "/api/search", methods: []string{http.MethodGet}},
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
		if !routeMatches(candidate, r.URL.Path) {
			continue
		}
		if candidate.queryFallback && sessionListUsesSearch(r) {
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
		if routeMatches(candidate, path) {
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
		if !ok || !routeMatchesValues(candidate, values) {
			continue
		}
		if candidate.queryFallback && sessionListUsesSearch(r) {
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

// routeMatches applies route-specific exclusions after the generic pattern
// matcher has captured dynamic values.  Special FastAPI endpoints such as
// /api/sessions/console must remain on Python while the generic detail route
// moves to Go.
func routeMatches(candidate route, path string) bool {
	values, ok := routeMatch(candidate.path, path)
	return ok && routeMatchesValues(candidate, values)
}

func routeMatchesValues(candidate route, values map[string]string) bool {
	for name, excluded := range candidate.excludedValues {
		if _, blocked := excluded[values[name]]; blocked {
			return false
		}
	}
	return true
}

// sessionListUsesSearch mirrors the Python/Starlette scalar-query contract:
// repeated values resolve to the last value, and only a non-empty trimmed
// value selects the Python full-text search handler.  nginx uses a more
// conservative duplicate-argument rule (see generateNginxMaps) because its
// $arg_* variables do not expose that last-value guarantee.
func sessionListUsesSearch(r *http.Request) bool {
	value, present := queryValue(r, "q")
	return present && strings.TrimSpace(value) != ""
}

func router(fallback *httputil.ReverseProxy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// /api/internal/* is an in-process authentication/delegation boundary.
		// nginx hides it from external clients, but the development gateway can
		// be reached directly; never let its Python fallback expose that route.
		if r.URL.Path == "/api/internal" || strings.HasPrefix(r.URL.Path, "/api/internal/") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(notFound{Error: "route not found"})
			return
		}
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
	sessionHandler := NewSessionHandler(database, authClient, configuration.Workspace)
	// Example session archives are still imported by the Python engine.  Keep
	// the list request on that implementation whenever the feature is enabled;
	// otherwise a first-time user would see an empty list because the Go
	// read-only handler has no importer yet.  The proxy is deliberately scoped
	// to this route so all other migrated session reads remain on Go.
	var sessionListHandler http.Handler = sessionHandler
	if strings.TrimSpace(os.Getenv("BLADE_EXAMPLE_SESSION_PATHS")) != "" {
		// Reuse the explicitly selected development upstream when present.  A
		// custom --dev-fallback may point at a different host/port (and may
		// intentionally carry a path prefix); silently rebuilding 127.0.0.1 here
		// would send example imports to the wrong Python process.
		if fallback != nil {
			sessionListHandler = fallback
		} else {
			exampleProxyURL := &url.URL{Scheme: "http", Host: "127.0.0.1:" + pythonPort}
			sessionListHandler = httputil.NewSingleHostReverseProxy(exampleProxyURL)
		}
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
		case "/api/search":
			routes[i].handler = NewSearchHandler(database, authClient, configuration.Workspace, driver)
		case sessionListPath:
			routes[i].handler = sessionListHandler
		case sessionDetailPath:
			routes[i].handler = sessionHandler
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
	nginxMap := fs.Bool("nginx-map", false, "emit nginx http-context route maps")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *nginx == *nginxMap {
		return errors.New("exactly one of --nginx or --nginx-map is required")
	}
	if *nginxMap {
		return generateNginxMaps()
	}
	return generateNginxLocations()
}

func generateNginxLocations() error {
	for _, route := range routes {
		location, err := nginxLocationForRoute(route)
		if err != nil {
			return err
		}
		if _, err := fmt.Fprintf(os.Stdout, "%s {\n", location); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(os.Stdout, "    proxy_pass %s;\n", nginxUpstreamVariable(route)); err != nil {
			return err
		}
		if _, err := fmt.Fprint(os.Stdout, "    include /etc/nginx/blade-agent-proxy.conf;\n}\n"); err != nil {
			return err
		}
	}
	return nil
}

// generateNginxMaps emits only http-context directives.  The generated route
// locations are included inside the server block, where nginx's `map`
// directive is illegal; keeping this companion file separate makes `nginx -t`
// validate the same layout that the runtime image consumes.
func generateNginxMaps() error {
	methodVariables := make(map[string][]string)
	for _, candidate := range routes {
		methodVariable := nginxMethodVariable(candidate)
		if previous, exists := methodVariables[methodVariable]; exists {
			if !sameMethods(previous, candidate.methods) {
				return fmt.Errorf("nginx method variable collision for route %q", candidate.path)
			}
			continue
		}
		methodVariables[methodVariable] = append([]string(nil), candidate.methods...)
	}
	variables := make([]string, 0, len(methodVariables))
	for variable := range methodVariables {
		variables = append(variables, variable)
	}
	sort.Strings(variables)
	firstBlock := true
	for _, methodVariable := range variables {
		if !firstBlock {
			if _, err := fmt.Fprintln(os.Stdout); err != nil {
				return err
			}
		}
		firstBlock = false
		if _, err := fmt.Fprintf(os.Stdout, "map $request_method %s {\n", methodVariable); err != nil {
			return err
		}
		if _, err := fmt.Fprintln(os.Stdout, "    default http://blade_agent_uvicorn;"); err != nil {
			return err
		}
		for _, method := range methodVariables[methodVariable] {
			if _, err := fmt.Fprintf(os.Stdout, "    %s http://blade_agent_go;\n", method); err != nil {
				return err
			}
		}
		if _, err := fmt.Fprintln(os.Stdout, "}"); err != nil {
			return err
		}
	}

	for _, candidate := range routes {
		if !candidate.queryFallback {
			continue
		}
		if !firstBlock {
			if _, err := fmt.Fprintln(os.Stdout); err != nil {
				return err
			}
		}
		firstBlock = false
		methodVariable := nginxMethodVariable(candidate)
		// `$arg_q` is generally the first value for a repeated argument, while
		// Starlette's scalar query parameter uses the last value. Inspect raw
		// `$args` instead. Go is selected only when q is absent, or when there is
		// exactly one plainly empty q; any duplicate/encoded q conservatively
		// stays on Python so `q=term&q=` cannot accidentally bypass full-text
		// search because a proxy guessed the wrong value.
		if _, err := fmt.Fprintf(os.Stdout, "map $args %s {\n", nginxUpstreamVariable(candidate)); err != nil {
			return err
		}
		if _, err := fmt.Fprintln(os.Stdout, "    default http://blade_agent_uvicorn;"); err != nil {
			return err
		}
		// nginx does not run regex map entries for an unset variable on all
		// supported versions.  Make the no-query case explicit; otherwise the
		// canonical GET /api/sessions would unexpectedly fall back to Python.
		if _, err := fmt.Fprintf(os.Stdout, "    \"\" %s;\n", methodVariable); err != nil {
			return err
		}
		// Percent-encoded arguments are left on Python. Besides avoiding an
		// incorrect decode in nginx, this covers encoded q names (%71) and
		// values whose whitespace semantics cannot be inferred from raw args.
		if _, err := fmt.Fprintf(os.Stdout, "    ~^(?!.*%%)(?!(?:[^&]*&)*q(?:=|&|$)).*$ %s;\n", methodVariable); err != nil {
			return err
		}
		// Exactly one q token with an empty value (`q` or `q=`), surrounded by
		// arbitrary non-q arguments, has the same normalized value as Go's
		// queryValue. Repeated q tokens deliberately do not match this rule.
		if _, err := fmt.Fprintf(os.Stdout, "    ~^(?!.*%%)(?:(?!q(?:=|&|$))[^&]*&)*q=?(?:&(?:(?!q(?:=|&|$))[^&]*))*$ %s;\n", methodVariable); err != nil {
			return err
		}
		if _, err := fmt.Fprintln(os.Stdout, "}"); err != nil {
			return err
		}
	}
	return nil
}

func routeVariableName(candidate route) string {
	name := strings.TrimSpace(candidate.name)
	if name == "" {
		name = strings.Trim(candidate.path, "/")
		name = strings.NewReplacer("/", "_", "{", "", "}", "", "-", "_").Replace(name)
	}
	if name == "" {
		return "route"
	}
	return name
}

func sameMethods(left, right []string) bool {
	if len(left) != len(right) {
		return false
	}
	for i := range left {
		if left[i] != right[i] {
			return false
		}
	}
	return true
}

func nginxMethodVariable(candidate route) string {
	methods := append([]string(nil), candidate.methods...)
	sort.Strings(methods)
	parts := make([]string, 0, len(methods))
	for _, method := range methods {
		method = strings.ToLower(strings.TrimSpace(method))
		if method == "" {
			method = "any"
		}
		parts = append(parts, method)
	}
	if len(parts) == 0 {
		parts = []string{"any"}
	}
	// Keep generated variable names below nginx's default variables_hash
	// bucket size.  Routes sharing a method set intentionally share a map.
	return "$ba_" + strings.Join(parts, "_")
}

func nginxUpstreamVariable(candidate route) string {
	if candidate.queryFallback {
		return "$ba_" + routeVariableName(candidate)
	}
	return nginxMethodVariable(candidate)
}

func nginxLocation(pattern string) (string, error) {
	return nginxLocationForRoute(route{path: pattern})
}

func nginxLocationForRoute(candidate route) (string, error) {
	parts := splitPath(candidate.path)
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
			name := strings.TrimSuffix(strings.TrimPrefix(part, "{"), "}")
			if name == "" || strings.ContainsAny(name, "{}") {
				return "", fmt.Errorf("invalid route parameter %q", part)
			}
			if exclusions := candidate.excludedValues[name]; len(exclusions) > 0 {
				values := make([]string, 0, len(exclusions))
				for value := range exclusions {
					if value == "" || strings.ContainsAny(value, `\\.^$*+?()[{|`) {
						return "", fmt.Errorf("invalid route exclusion %q", value)
					}
					values = append(values, regexp.QuoteMeta(value)+"/?$")
				}
				sort.Strings(values)
				b.WriteString("(?!")
				for i, value := range values {
					if i > 0 {
						b.WriteByte('|')
					}
					b.WriteString(value)
				}
				b.WriteByte(')')
			}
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
