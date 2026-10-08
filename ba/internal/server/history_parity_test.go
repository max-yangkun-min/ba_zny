package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	"github.com/blade-hq/blade-agent/ba/internal/host/projections"
	_ "modernc.org/sqlite"
)

type fixtureRoundTrip func(*http.Request) (*http.Response, error)

func (f fixtureRoundTrip) RoundTrip(request *http.Request) (*http.Response, error) {
	return f(request)
}

// TestHistoryMessagesFixtureEndpoint and TestHistoryTurnsFixtureEndpoint are a
// deliberately small seam for the Python/SDK context-parity test. The Python
// test owns fixture creation; these tests open that same workspace and run the
// real Go handler (with its normal readable-session middleware), writing the
// HTTP response body to the requested file. Keeping the seam in a Go test
// avoids adding a production command or a second cross-process protocol just
// for parity coverage.
//
// Both endpoints share one harness because the fixture setup is identical and
// duplicating it would let the two drift.
func TestHistoryMessagesFixtureEndpoint(t *testing.T) {
	runHistoryFixtureEndpoint(t, "/messages")
}

// TestHistoryTurnsFixtureEndpoint exercises /turns, including the locate window
// that Go took over from Python (#2865).
func TestHistoryTurnsFixtureEndpoint(t *testing.T) {
	runHistoryFixtureEndpoint(t, "/turns")
}

func TestHistoryTurnCommandsFixtureEndpoint(t *testing.T) {
	runHistoryFixtureEndpoint(t, "/turn-commands")
}

// The upload parity test reads real JSONL through the shared Go reader.
// No projection is mocked.
func TestRunnerLogFixtureEndpoint(t *testing.T) {
	workspace := os.Getenv("BLADE_HISTORY_PARITY_WORKSPACE")
	output := os.Getenv("BLADE_HISTORY_PARITY_OUTPUT")
	body := os.Getenv("BLADE_HISTORY_PARITY_LOG_REQUEST")
	if workspace == "" || output == "" || body == "" {
		t.Skip("enabled by the cross-language upload parity test")
	}
	var input struct {
		SessionID string `json:"session_id"`
		Context   bool   `json:"include_context"`
		After     uint64 `json:"after_log_seq"`
	}
	if err := json.Unmarshal([]byte(body), &input); err != nil {
		t.Fatal(err)
	}
	reader := RunnerLogReader{Workspace: workspace, SessionID: input.SessionID, IncludeContext: input.Context}
	records, err := reader.Read(context.Background(), input.After)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]any{"records": records})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(output, raw, 0600); err != nil {
		t.Fatal(err)
	}
}

func runHistoryFixtureEndpoint(t *testing.T, endpoint string) {
	workspace := os.Getenv("BLADE_HISTORY_PARITY_WORKSPACE")
	sessionID := os.Getenv("BLADE_HISTORY_PARITY_SESSION")
	userID := os.Getenv("BLADE_HISTORY_PARITY_USER")
	output := os.Getenv("BLADE_HISTORY_PARITY_OUTPUT")
	if workspace == "" || sessionID == "" || userID == "" || output == "" {
		t.Skip("fixture endpoint seam is enabled only by the cross-language parity test")
	}
	query := os.Getenv("BLADE_HISTORY_PARITY_QUERY")

	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	database.SetMaxOpenConns(1)
	if _, err := database.Exec(`
		CREATE TABLE sessions(id TEXT PRIMARY KEY, user_id TEXT, shared BOOLEAN);
		INSERT INTO sessions(id, user_id, shared) VALUES (?, ?, 0)
	`, sessionID, userID); err != nil {
		t.Fatal(err)
	}

	// The fixture does not depend on an OAuth deployment. This in-memory upstream
	// returns the same identity that the Python test assigned to the session,
	// allowing the production auth middleware to establish owner context and
	// preserve private Context content in the response without opening a port.
	identity, err := json.Marshal(map[string]string{"user_id": userID})
	if err != nil {
		t.Fatal(err)
	}
	authHTTP := &http.Client{Transport: fixtureRoundTrip(func(r *http.Request) (*http.Response, error) {
		status := http.StatusOK
		if r.URL.Path != "/api/internal/whoami" {
			status = http.StatusNotFound
		}
		return &http.Response{
			StatusCode: status,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(string(identity))),
			Request:    r,
		}, nil
	})}
	authClient, err := auth.NewClient("http://fixture.invalid", authHTTP, time.Second)
	if err != nil {
		t.Fatal(err)
	}

	// Use the production builder, not the BasicHistoryProjector fallback: the
	// fallback exists for local smoke tests and numbers turns from zero, so
	// parity runs against it would compare the wrong implementation.
	projector, err := NewBuilderProjectorFactory(func() *projections.ProjectionBuilder {
		return projections.NewBuilder(projections.BuilderOptions{
			DisplayNameResolver: projections.DefaultToolDisplayName,
		})
	})
	if err != nil {
		t.Fatal(err)
	}
	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), projector)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithReadableSessionAuth(authClient, database)
	request := httptest.NewRequest(
		http.MethodGet,
		"/api/sessions/"+url.PathEscape(sessionID)+endpoint+query,
		nil,
	)
	request.Header.Set("Authorization", "Bearer parity-fixture")
	recorder := httptest.NewRecorder()
	if endpoint == "/messages" {
		handler.MessagesHandler().ServeHTTP(recorder, request)
	} else if endpoint == "/turn-commands" {
		handler.TurnCommandsHandler().ServeHTTP(recorder, request)
	} else {
		handler.TurnsHandler().ServeHTTP(recorder, request)
	}
	if recorder.Code != http.StatusOK {
		t.Fatalf("Go %s%s status=%d body=%s", endpoint, query, recorder.Code, recorder.Body.String())
	}
	if err := os.WriteFile(output, recorder.Body.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}
