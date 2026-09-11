package server

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// writeDist materializes a minimal build so the handler has a real file to
// serve. Only index.html belongs to Go; assets are listed here to prove the
// handler never serves them.
func writeDist(t *testing.T, body string) string {
	t.Helper()
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "index.html"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	assets := filepath.Join(dir, "assets")
	if err := os.MkdirAll(assets, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assets, "app.js"), []byte("console.log('ok')"), 0o600); err != nil {
		t.Fatal(err)
	}
	return dir
}

func TestFrontendHandlerServesAppShellForClientRoutes(t *testing.T) {
	handler := NewFrontendHandler(writeDist(t, "<html>app</html>"))
	if !handler.Available() {
		t.Fatal("handler should report an available build")
	}

	for _, path := range []string{"/chat/2026-0911-0707-ymxpmnig", "/projects", "/a/b/c"} {
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, path, nil))
		if recorder.Code != http.StatusOK {
			t.Fatalf("path=%q status=%d", path, recorder.Code)
		}
		if !strings.Contains(recorder.Body.String(), "app") {
			t.Fatalf("path=%q body=%q", path, recorder.Body.String())
		}
		// A cached app shell pins the previous build after an upgrade, and the
		// hashed asset URLs inside it are then stale.
		if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
			t.Fatalf("path=%q cache-control=%q", path, got)
		}
	}
}

// A page probe that receives 405 while GET returns 200 reads as an outage. The
// Python fallback only registered GET, which is the defect this route fixes.
func TestFrontendHandlerAnswersHead(t *testing.T) {
	handler := NewFrontendHandler(writeDist(t, "<html>app</html>"))
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodHead, "/chat/x", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d", recorder.Code)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("cache-control=%q", got)
	}
	if recorder.Body.Len() != 0 {
		t.Fatalf("HEAD returned a body: %q", recorder.Body.String())
	}
}

// A conditional request must keep the no-store header on the 304. Without it a
// revalidating client can be told "unchanged" while no longer holding a
// no-store directive, which is exactly how a stale app shell survives an
// upgrade.
func TestFrontendHandlerConditionalRequestKeepsNoStore(t *testing.T) {
	handler := NewFrontendHandler(writeDist(t, "<html>app</html>"))

	first := httptest.NewRecorder()
	handler.ServeHTTP(first, httptest.NewRequest(http.MethodGet, "/chat/x", nil))
	etag := first.Header().Get("ETag")
	if etag == "" {
		t.Fatal("expected an ETag")
	}

	revalidated := httptest.NewRecorder()
	request := httptest.NewRequest(http.MethodGet, "/chat/x", nil)
	request.Header.Set("If-None-Match", etag)
	handler.ServeHTTP(revalidated, request)
	if revalidated.Code != http.StatusNotModified {
		t.Fatalf("status=%d want 304", revalidated.Code)
	}
	if got := revalidated.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("304 cache-control=%q", got)
	}
}

// Without a build the handler must not claim client routes. Reporting
// unavailable is what keeps the route unowned so the request reaches the
// previous owner instead of becoming a 404 for every page in the deployment.
func TestFrontendHandlerUnavailableWithoutBuild(t *testing.T) {
	for _, dir := range []string{"", t.TempDir()} {
		handler := NewFrontendHandler(dir)
		if handler.Available() {
			t.Fatalf("dir=%q reported available", dir)
		}
		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/chat/x", nil))
		if recorder.Code != http.StatusNotFound {
			t.Fatalf("dir=%q status=%d", dir, recorder.Code)
		}
	}
}

// The fallback matches almost every path, so its excluded prefixes are the only
// thing keeping JSON endpoints out of it. A mistyped API call that receives
// HTML looks like a successful page load to the client.
func TestSPAFallbackExcludesDynamicPrefixes(t *testing.T) {
	candidate := routeByName(t, "spa_fallback")
	for _, path := range []string{"/api/typo", "/api", "/frontend_config/settings.json", "/static/x.js"} {
		if _, ok := matchRoute(candidate, path); ok {
			t.Fatalf("path=%q must not be claimed by the SPA fallback", path)
		}
	}
	for _, path := range []string{"/chat/x", "/projects", "/"} {
		if _, ok := matchRoute(candidate, path); !ok {
			t.Fatalf("path=%q should be claimed by the SPA fallback", path)
		}
	}
}

// Registration order is what makes the specific routes win: the fallback is
// last, so anything registered above it is matched first.
func TestSPAFallbackIsRegisteredLast(t *testing.T) {
	if got := routes[len(routes)-1].name; got != "spa_fallback" {
		t.Fatalf("last route is %q, want spa_fallback", got)
	}
}

// An unregistered /api path has to keep the JSON 404 contract; the SPA route
// must not intercept it even though its pattern would otherwise match.
func TestRouterKeepsAPINotFoundJSON(t *testing.T) {
	handler := NewFrontendHandler(writeDist(t, "<html>app</html>"))
	table := cloneRoutes(routes)
	for i := range table {
		if table[i].path == SPAFallbackPath {
			table[i].handler = handler
		}
	}
	r := httptest.NewRecorder()
	routerWithRoutes(table, nil).ServeHTTP(r, httptest.NewRequest(http.MethodGet, "/api/typo", nil))
	if r.Code != http.StatusNotFound {
		t.Fatalf("status=%d body=%s", r.Code, r.Body.String())
	}
	if !strings.Contains(r.Header().Get("Content-Type"), "application/json") {
		t.Fatalf("content-type=%q", r.Header().Get("Content-Type"))
	}
	if strings.Contains(r.Body.String(), "<html>") {
		t.Fatalf("API 404 returned HTML: %s", r.Body.String())
	}
}

// A path converter captures a leading empty segment, so `//api/sessions`
// produces spa_path="/api/sessions" rather than a value starting with the
// excluded prefix. Testing only the request path would let a malformed API
// spelling reach the app shell.
func TestSPAFallbackRejectsMalformedExcludedPaths(t *testing.T) {
	candidate := routeByName(t, "spa_fallback")
	for _, path := range []string{"//api/sessions", "//static/x", "//frontend_config/y"} {
		if _, ok := matchRoute(candidate, path); ok {
			t.Fatalf("path=%q must not be claimed by the SPA fallback", path)
		}
	}
}

// The nginx template sends only non-excluded paths to this route, but a direct
// `ba serve` reaches it with any path. If the two exclusion lists drift, a
// dynamic endpoint ends up answering with the app shell on one entry point and
// not the other, which is exactly the kind of difference nobody notices until a
// client parses HTML as JSON.
func TestSPAFallbackExclusionsMatchNginxTemplate(t *testing.T) {
	templatePath := filepath.Join("..", "..", "..", "docker", "runtime", "nginx.conf.template")
	content, err := os.ReadFile(templatePath)
	if err != nil {
		t.Fatalf("read nginx template: %v", err)
	}
	// Anchor on the SPA location's own text. Searching for the bare prefix would
	// match the hidden-file location first, which also starts with ^/(?! .
	const marker = "location ~ ^/(?!api/|"
	start := strings.Index(string(content), marker)
	if start < 0 {
		t.Fatal("SPA location not found in the nginx template")
	}
	line := string(content)[start:]
	line = line[:strings.IndexByte(line, '\n')]
	// The location line continues with " {" after the regex, so cut at the
	// closing parenthesis of the negative lookahead rather than trimming a suffix.
	close := strings.Index(line, ").*$")
	if close < 0 {
		t.Fatalf("unexpected SPA location line: %q", line)
	}
	inner := strings.TrimPrefix(line[:close], "location ~ ^/(?!")
	prefixes := strings.Split(inner, "|")

	candidate := routeByName(t, "spa_fallback")
	normalized := make(map[string]bool, len(prefixes))
	for _, prefix := range prefixes {
		// The template spells each exclusion with a trailing separator and
		// escapes the dot; Go stores it as a path prefix without one.
		value := "/" + strings.TrimSuffix(strings.ReplaceAll(prefix, "\\.", "."), "/")
		normalized[value] = true
	}
	for _, excluded := range candidate.excludedPrefixes {
		if !normalized[excluded] {
			t.Fatalf("Go excludes %q but the nginx template does not", excluded)
		}
		delete(normalized, excluded)
	}
	if len(normalized) != 0 {
		t.Fatalf("nginx template excludes prefixes Go does not: %v", normalized)
	}
}

// The generated nginx locations must not contain a catch-all. It would render
// as a regex location, and nginx prefers a regex location over the plain prefix
// locations that own /api/, so every JSON endpoint would start answering HTML.
// The template declares that location itself; see docker/runtime/nginx.conf.template.
func TestGeneratedNginxLocationsHaveNoCatchAll(t *testing.T) {
	locations, err := renderNginxLocations()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(locations, "location ~ ^/.*") {
		t.Fatalf("generated a catch-all location:\n%s", locations)
	}
	if strings.Contains(locations, nginxUpstreamVariable(routeByName(t, "spa_fallback"))) {
		t.Fatalf("SPA fallback must not have a generated upstream variable")
	}
}

// renderNginxLocations captures the generator output so a test can assert on it
// without spawning the CLI.
func renderNginxLocations() (string, error) {
	var buf strings.Builder
	stdout := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		return "", err
	}
	os.Stdout = w
	err = generateNginxLocations()
	w.Close()
	os.Stdout = stdout
	if err != nil {
		return "", err
	}
	if _, err := io.Copy(&buf, r); err != nil {
		return "", err
	}
	return buf.String(), nil
}
