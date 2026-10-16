package metrics

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

const pythonRouteFamilySource = "server/src/blade_agent/server/http_admission.py"

var pythonFamilyReturn = regexp.MustCompile(`return (?:[A-Za-z_]+ \+ )?"([a-z0-9-]+)"`)

var pythonFamilySet = regexp.MustCompile(`"([a-z0-9-]+)"`)

// TestRouteFamilyVocabularyMatchesPython locks the shared families.
//
// The check is about the vocabulary, not about every path: the two
// implementations route different traffic (Python never sees /proxy/*, and the
// gateway answers /metrics itself), so requiring identical output for identical
// paths would be wrong. What must hold is that a family the gateway assigns for
// a path Python also serves is a name Python already produces, so one Grafana
// panel can group both layers by route.
func TestRouteFamilyVocabularyMatchesPython(t *testing.T) {
	source, err := os.ReadFile(filepath.Join("..", "..", "..", pythonRouteFamilySource))
	if err != nil {
		t.Skipf("Python source not available: %v", err)
	}
	body := extractPythonFunction(string(source), "def request_route_family(")
	if body == "" {
		t.Fatal("could not locate request_route_family in the Python source")
	}
	pythonFamilies := map[string]bool{}
	for _, match := range pythonFamilyReturn.FindAllStringSubmatch(body, -1) {
		pythonFamilies[match[1]] = true
	}
	for _, match := range pythonFamilySet.FindAllStringSubmatch(body, -1) {
		pythonFamilies[match[1]] = true
	}
	if strings.Contains(body, `"-health"`) {
		for _, action := range []string{"browser"} {
			pythonFamilies[action+"-health"] = true
		}
	}
	if len(pythonFamilies) == 0 {
		t.Fatalf("parsed no families from %s; the parser no longer matches", pythonRouteFamilySource)
	}
	for _, anchor := range []string{"workspace-transfer", "socketio", "sessions"} {
		if !pythonFamilies[anchor] {
			t.Fatalf("parser extracted no %q from %s; the parser is stale", anchor, pythonRouteFamilySource)
		}
	}

	shared := []string{
		"workspace-transfer", "sessions", "ls", "stop", "app-cli", "background-tasks",
		"browser-health", "search", "projects", "chat-groups",
		"agent-board", "auth", "version", "daemon", "scheduled-tasks", "socketio",
	}
	for _, family := range shared {
		if !pythonFamilies[family] {
			t.Errorf(
				"family %q is assigned by the gateway but unknown to Python's request_route_family",
				family,
			)
		}
	}
}

// TestRouteLabelMatchesPythonFamiliesForSharedPaths checks the mapping itself,
// not just the vocabulary: the same path must land in the same family on both
// sides for the routes both implementations serve.
func TestRouteLabelMatchesPythonFamiliesForSharedPaths(t *testing.T) {
	shared := map[string]string{
		"/api/sessions/abc/files/x.png":    "workspace-transfer",
		"/api/sessions/abc/ls":             "ls",
		"/api/sessions/abc/stop":           "stop",
		"/api/sessions/abc/browser/health": "browser-health",
		"/api/sessions/abc":                "sessions",
		"/api/search":                      "search",
		"/api/projects/9":                  "projects",
		"/socket.io/":                      "socketio",
	}
	for path, want := range shared {
		if got := RouteLabel(requestFor(path)); got != want {
			t.Errorf("RouteLabel(%q) = %q, want %q to match Python", path, got, want)
		}
	}
}

func extractPythonFunction(source, signature string) string {
	start := strings.Index(source, signature)
	if start < 0 {
		return ""
	}
	lines := strings.Split(source[start:], "\n")
	var body []string
	for index, line := range lines {
		if index == 0 {
			continue
		}
		if line != "" && !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			break
		}
		body = append(body, line)
	}
	return strings.Join(body, "\n")
}
