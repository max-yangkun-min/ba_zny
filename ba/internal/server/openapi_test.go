package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func renderAPIDocument(t *testing.T, publicSharing bool) map[string]any {
	t.Helper()
	body, err := APIDocument(apiDocumentOptions{publicSharing: publicSharing})
	if err != nil {
		t.Fatal(err)
	}
	var document map[string]any
	if err := json.Unmarshal(body, &document); err != nil {
		t.Fatalf("generated document is not valid JSON: %v", err)
	}
	return document
}

func documentPaths(t *testing.T, document map[string]any) map[string]map[string]any {
	t.Helper()
	raw, _ := document["paths"].(map[string]any)
	paths := make(map[string]map[string]any, len(raw))
	for path, operations := range raw {
		entry, _ := operations.(map[string]any)
		paths[path] = entry
	}
	return paths
}

// The document describes an API owned by two servers. A Go-only document tells
// callers that every Python-owned endpoint no longer exists.
func TestAPIDocumentCoversBothServers(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for path, wantSource := range map[string]string{
		"/api/search":                "go",
		"/api/solutions":             "python",
		"/api/daemon/instances":      "python",
		phoneDevicesPath:             "go",
		"/api/phone/key":             "python",
		browserWSPath:                "go",
		daemonWSPath:                 "go",
		daemonTerminalPath:           "go",
		browserStatusPath:            "go",
		browserClientsPath:           "go",
		"/api/browser/extension.zip": "python",
	} {
		operations, ok := paths[path]
		if !ok {
			t.Fatalf("%s missing from the document", path)
		}
		get, _ := operations["get"].(map[string]any)
		if get["x-served-by"] != wantSource {
			t.Fatalf("%s should be served by %s, got %v", path, wantSource, get["x-served-by"])
		}
	}
	for _, path := range []string{daemonWSPath, daemonTerminalPath} {
		operation := paths[path]["get"].(map[string]any)
		responses := operation["responses"].(map[string]any)
		if responses["101"] == nil || responses["200"] != nil {
			t.Fatalf("invalid WebSocket operation for %s: %v", path, operation)
		}
	}
	phone := paths[phoneDevicesPath]["get"].(map[string]any)
	phoneResponses := phone["responses"].(map[string]any)
	if !strings.Contains(fmt.Sprint(phoneResponses["200"]), "#/components/schemas/PhoneDeviceList") ||
		phoneResponses["503"] == nil || phoneResponses["504"] == nil {
		t.Fatalf("phone list lost its response contract: %v", phoneResponses)
	}
	for path, method := range map[string]string{
		"/api/phone/devices/{phone_id}": "delete", "/api/phone/key/reset": "post", "/api/phone/key": "delete",
	} {
		op, _ := paths[path][method].(map[string]any)
		if op["x-served-by"] != "python" {
			t.Fatalf("%s %s should be Python, got %v", method, path, op)
		}
	}
	command, _ := paths[browserCommandPath]["post"].(map[string]any)
	if command["x-served-by"] != "go" || command["requestBody"] == nil {
		t.Fatalf("Go browser command lost its request schema: %v", command)
	}
	status, _ := paths[browserStatusPath]["get"].(map[string]any)
	if !strings.Contains(fmt.Sprint(status["parameters"]), "session_id") {
		t.Fatalf("Go browser status lost its session query parameter: %v", status)
	}
}

// A path can be split between the servers: Go answers one method, Python
// another. Go wins for the methods it owns.
func TestAPIDocumentPrefersGoForSharedPaths(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for _, path := range []string{"/api/sessions", agentBoardProjectSessionsPath, agentBoardTasksPath} {
		operations := paths[path]
		if get, _ := operations["get"].(map[string]any); get["x-served-by"] != "go" {
			t.Fatalf("GET %s should be Go, got %v", path, get)
		}
		postOwner := "python"
		if path == "/api/sessions" {
			postOwner = "go"
		}
		if post, _ := operations["post"].(map[string]any); post["x-served-by"] != postOwner {
			t.Fatalf("POST %s should be %s, got %v", path, postOwner, post)
		}
	}
	path := agentBoardProjectSessionsPath + "/{session_id}"
	if del, _ := paths[path]["delete"].(map[string]any); del["x-served-by"] != "python" {
		t.Fatalf("DELETE %s should be Python, got %v", path, del)
	}
	for method, owner := range map[string]string{"get": "go", "patch": "python", "delete": "python"} {
		if operation, _ := paths[agentBoardTaskPath][method].(map[string]any); operation["x-served-by"] != owner {
			t.Fatalf("%s %s should be %s, got %v", method, agentBoardTaskPath, owner, operation)
		}
	}
}

// `/docs` builds request bodies from these models; without them Swagger cannot
// construct a call and schema-based tooling loses its types.
func TestAPIDocumentCarriesPythonSchemas(t *testing.T) {
	document := renderAPIDocument(t, false)
	components, _ := document["components"].(map[string]any)
	schemas, _ := components["schemas"].(map[string]any)
	if len(schemas) == 0 {
		t.Fatal("no component schemas")
	}
	entry, ok := schemas["ScheduledTaskUpdateRequest"].(map[string]any)
	if !ok {
		t.Fatal("ScheduledTaskUpdateRequest missing")
	}
	properties, _ := entry["properties"].(map[string]any)
	enabled, _ := properties["enabled"].(map[string]any)
	if enabled["type"] != "boolean" {
		t.Fatalf("schema shape changed: %v", enabled)
	}
}

// The internal payload-log API is marked include_in_schema=False on the Python
// side; AGENTS.md forbids advertising it. It must never reach the document.
func TestAPIDocumentExcludesInternalEndpoints(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for path := range paths {
		if !contains(path, "payloads") {
			continue
		}
		t.Fatalf("internal endpoint leaked into the document: %s", path)
	}
	for _, path := range []string{"/metrics", "/config.json"} {
		if _, ok := paths[path]; ok {
			t.Fatalf("%s must stay outside the integration document", path)
		}
	}
}

// Sharing routes are unregistered when the switch is off, so documenting them
// would advertise 404s.
func TestAPIDocumentFollowsPublicSharingSwitch(t *testing.T) {
	off := documentPaths(t, renderAPIDocument(t, false))
	// `/api/sessions/{id}/share-file` is a different feature (export a file into
	// the workspace) and stays available, so assert on the routes the switch
	// actually owns rather than on every path containing "share".
	for _, path := range []string{"/api/share/{token}", "/api/share/{token}/media/{asset_id}", "/api/sessions/{session_id}/share"} {
		if _, ok := off[path]; ok {
			t.Fatalf("%s documented while sharing is off", path)
		}
	}
	// `/share-file` exports a workspace file and stays available with sharing
	// off; it must keep its typed declaration rather than degrade to a stub.
	shareFile, ok := off["/api/sessions/{session_id}/share-file"]["post"].(map[string]any)
	if !ok {
		t.Fatal("POST /api/sessions/{id}/share-file must stay documented when sharing is off")
	}
	if shareFile["requestBody"] == nil {
		t.Fatal("share-file lost its request body")
	}
	on := documentPaths(t, renderAPIDocument(t, true))
	if _, ok := on["/api/share/{token}"]; !ok {
		t.Fatal("sharing routes must appear when sharing is enabled")
	}
	// The export registers sharing routes so their typed declarations exist;
	// without this the create-share operation would be a bodyless stub.
	create, ok := on["/api/sessions/{session_id}/share"]["post"].(map[string]any)
	if !ok {
		t.Fatal("POST /api/sessions/{id}/share missing")
	}
	if create["requestBody"] == nil {
		t.Fatal("create-share request body missing")
	}
}

// `{name}:activation` is reached at `/.../foo:activation`; dropping the literal
// tail documents a URL that does not exist.
func TestAPIPathKeepsLiteralSuffix(t *testing.T) {
	path, params := openAPIPath("/api/plugins/{name}:activation")
	if path != "/api/plugins/{name}:activation" {
		t.Fatalf("path=%q", path)
	}
	if len(params) != 1 || params[0] != "name" {
		t.Fatalf("params=%v", params)
	}
}

// The document changes with deployment switches, so a cached copy would survive
// a restart and describe the previous configuration.
func TestAPIDocumentHandlerDoesNotCache(t *testing.T) {
	recorder := httptest.NewRecorder()
	newAPIDocumentHandler(false).ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, "/openapi.json", nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d", recorder.Code)
	}
	if got := recorder.Header().Get("Cache-Control"); got != "no-store" {
		t.Fatalf("Cache-Control=%q", got)
	}
	var document map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &document); err != nil {
		t.Fatalf("body is not valid JSON: %v", err)
	}
}

func contains(haystack, needle string) bool {
	return len(haystack) >= len(needle) && (func() bool {
		for i := 0; i+len(needle) <= len(haystack); i++ {
			if haystack[i:i+len(needle)] == needle {
				return true
			}
		}
		return false
	})()
}

// Exporting the models without the operations that reference them leaves
// orphan `$ref`s and strips request bodies: Swagger could not build a single
// Python request. The operation objects must survive the merge.
func TestAPIDocumentKeepsPythonRequestBodies(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	operations, ok := paths["/api/scheduled-tasks/{task_id}"]
	if !ok {
		t.Fatal("/api/scheduled-tasks/{task_id} missing")
	}
	patch, ok := operations["patch"].(map[string]any)
	if !ok {
		t.Fatal("PATCH /api/scheduled-tasks/{task_id} missing")
	}
	if patch["requestBody"] == nil {
		t.Fatal("the request body was dropped; the operation is a stub")
	}
	if patch["x-served-by"] != "python" {
		t.Fatalf("x-served-by=%v", patch["x-served-by"])
	}
	// Query parameters travel with the operation objects too.
	list, ok := paths["/api-registry/resources"]["get"].(map[string]any)
	if !ok {
		t.Fatal("/api-registry/resources missing")
	}
	parameters, ok := list["parameters"].([]any)
	if !ok || len(parameters) == 0 {
		t.Fatal("query parameters were dropped with the operation objects")
	}
	if list["x-served-by"] != "python" {
		t.Fatalf("x-served-by=%v", list["x-served-by"])
	}
}

// Go's query parameters and response models are declared in
// `server/routes/go_schema.py` precisely so the document keeps them. The
// exported operation must win even when Go owns the method; only the ownership
// tag comes from the route table.
func TestAPIDocumentKeepsGoTypedDeclarations(t *testing.T) {
	document := renderAPIDocument(t, false)
	paths := documentPaths(t, document)
	schemas := document["components"].(map[string]any)["schemas"].(map[string]any)
	detail := schemas["SessionQueryDetail"].(map[string]any)
	props := detail["properties"].(map[string]any)
	if props["history_busy"] == nil {
		t.Fatal("public session detail lost history_busy")
	}
	hasBoolean := false
	for _, alternative := range props["history_busy"].(map[string]any)["anyOf"].([]any) {
		if alternative.(map[string]any)["type"] == "boolean" {
			hasBoolean = true
		}
	}
	if !hasBoolean {
		t.Fatal("history_busy must be boolean")
	}
	for _, required := range detail["required"].([]any) {
		if required == "history_busy" {
			t.Fatal("history_busy must remain optional")
		}
	}
	for _, field := range []string{"parent_session_id", "subagent_name", "subagent_readonly"} {
		if props[field] == nil {
			t.Fatalf("public session detail lost %s", field)
		}
	}
	counts := schemas["ProjectTaskSummary"].(map[string]any)["properties"].(map[string]any)
	if len(counts) != 5 || counts["todo"] == nil || counts["running"] == nil || counts["ended"] == nil || counts["archive"] == nil {
		t.Fatalf("unexpected board columns: %v", counts)
	}
	list, ok := paths["/api/sessions"]["get"].(map[string]any)
	if !ok {
		t.Fatal("GET /api/sessions missing")
	}
	if list["x-served-by"] != "go" {
		t.Fatalf("x-served-by=%v", list["x-served-by"])
	}
	parameters, ok := list["parameters"].([]any)
	if !ok || len(parameters) == 0 {
		t.Fatal("Go-owned operation lost its declared query parameters")
	}
	names := map[string]bool{}
	for _, parameter := range parameters {
		entry, _ := parameter.(map[string]any)
		if name, ok := entry["name"].(string); ok {
			names[name] = true
		}
	}
	for _, want := range []string{"limit", "offset", "q", "sort"} {
		if !names[want] {
			t.Fatalf("parameter %q missing, got %v", want, names)
		}
	}
	responses, _ := list["responses"].(map[string]any)
	if _, ok := responses["200"]; !ok {
		t.Fatal("response declaration missing")
	}
}

// The Engine.IO transport is not an integrable REST API; documenting it invites
// client generators to emit calls against it.
func TestAPIDocumentExcludesSocketIOTransport(t *testing.T) {
	paths := documentPaths(t, renderAPIDocument(t, false))
	for path := range paths {
		if strings.Contains(path, "socket.io") {
			t.Fatalf("transport leaked into the document: %s", path)
		}
	}
}
