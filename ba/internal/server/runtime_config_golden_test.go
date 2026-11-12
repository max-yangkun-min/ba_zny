package server

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// The golden fixture was recorded from the Python implementation
// (GET /api/config against a real .sessions.db) so this test fails when the Go
// response drifts from what the frontend already receives.
//
// Regenerating it requires a Python environment; see
// docs/specs/261109-go-model-catalog/tasks.md task 7.
func loadRuntimeConfigGolden(t *testing.T) map[string]any {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "runtime_config_golden.json"))
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	var golden map[string]any
	if err := json.Unmarshal(raw, &golden); err != nil {
		t.Fatalf("decode golden: %v", err)
	}
	return golden
}

func TestRuntimeConfigMatchesPythonGolden(t *testing.T) {
	prefs := newTestPrefs(t)
	// Seed exactly what the recording environment had stored.
	setPlatformPreference(t, prefs, preferenceNavSettings, `{"schema_version":1,"tabs":[
		{"id":"skills","visible":true,"name":"","icon":"","open_mode":"panel","url":""},
		{"id":"knowledge","visible":true,"name":"","icon":"","open_mode":"panel","url":""},
		{"id":"apps","visible":true,"name":"","icon":"","open_mode":"panel","url":""},
		{"id":"factory","visible":true,"name":"","icon":"","open_mode":"window","url":""},
		{"id":"group-chat","visible":true,"name":"","icon":"","open_mode":"panel","url":""},
		{"id":"scheduled","visible":true,"name":"","icon":"","open_mode":"panel","url":""}
	]}`)

	handler := NewRuntimeConfigHandler(prefs, nil, nil)
	env := map[string]string{
		"BLADE_OS_PATH":       "http://localhost/",
		serviceEnvHub:         "http://localhost:9000",
		serviceEnvOS:          "http://localhost/",
		"BLADE_AGENT_VERSION": "development",
	}
	handler.env = func(key string) string { return env[key] }

	recorder := httptest.NewRecorder()
	handler.Handler().ServeHTTP(recorder, httptest.NewRequest(http.MethodGet, runtimeConfigPath, nil))
	if recorder.Code != http.StatusOK {
		t.Fatalf("status=%d", recorder.Code)
	}
	var got map[string]any
	if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	assertMapsEqual(t, "runtime config", loadRuntimeConfigGolden(t), got)
}

// assertMapsEqual compares every key and reports the first difference with a
// path, so a drift names the field instead of dumping both payloads.
func assertMapsEqual(t *testing.T, path string, want, got map[string]any) {
	t.Helper()
	for key, wantValue := range want {
		gotValue, present := got[key]
		if !present {
			t.Fatalf("%s.%s missing from Go response", path, key)
		}
		if !valuesEqual(wantValue, gotValue) {
			t.Fatalf("%s.%s = %#v, want %#v", path, key, gotValue, wantValue)
		}
	}
	for key := range got {
		if _, present := want[key]; !present {
			t.Fatalf("%s.%s present in Go response but absent in Python", path, key)
		}
	}
}

func valuesEqual(want, got any) bool {
	wantJSON, err := json.Marshal(want)
	if err != nil {
		return false
	}
	gotJSON, err := json.Marshal(got)
	if err != nil {
		return false
	}
	return string(wantJSON) == string(gotJSON)
}
