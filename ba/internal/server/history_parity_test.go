package server

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
	"time"

	"github.com/blade-hq/blade-agent/ba/internal/auth"
	_ "modernc.org/sqlite"
)

// TestHistoryMessagesFixtureEndpoint is a deliberately small seam for the
// Python/SDK context-parity test. The Python test owns fixture creation; this
// test opens that same workspace and runs the real Go /messages handler (with
// its normal readable-session middleware), writing the HTTP response body to
// the requested file. Keeping the seam in a Go test avoids adding a production
// command or a second cross-process protocol just for parity coverage.
func TestHistoryMessagesFixtureEndpoint(t *testing.T) {
	workspace := os.Getenv("BLADE_HISTORY_PARITY_WORKSPACE")
	sessionID := os.Getenv("BLADE_HISTORY_PARITY_SESSION")
	userID := os.Getenv("BLADE_HISTORY_PARITY_USER")
	output := os.Getenv("BLADE_HISTORY_PARITY_OUTPUT")
	if workspace == "" || sessionID == "" || userID == "" || output == "" {
		t.Skip("fixture endpoint seam is enabled only by the cross-language parity test")
	}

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

	// The fixture does not depend on an OAuth deployment. This local upstream
	// returns the same identity that the Python test assigned to the session,
	// allowing the production auth middleware to establish owner context and
	// preserve private Context content in the response.
	authUpstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/internal/whoami" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		body, marshalErr := json.Marshal(map[string]string{"user_id": userID})
		if marshalErr != nil {
			t.Fatalf("marshal fixture identity: %v", marshalErr)
		}
		_, _ = w.Write(body)
	}))
	defer authUpstream.Close()
	authClient, err := auth.NewClient(authUpstream.URL, authUpstream.Client(), time.Second)
	if err != nil {
		t.Fatal(err)
	}

	handler, err := NewHistoryHandler(NewFileHistoryLoader(workspace), nil)
	if err != nil {
		t.Fatal(err)
	}
	handler.WithReadableSessionAuth(authClient, database)
	request := httptest.NewRequest(
		http.MethodGet,
		"/api/sessions/"+url.PathEscape(sessionID)+"/messages",
		nil,
	)
	request.Header.Set("Authorization", "Bearer parity-fixture")
	recorder := httptest.NewRecorder()
	handler.MessagesHandler().ServeHTTP(recorder, request)
	if recorder.Code != http.StatusOK {
		t.Fatalf("Go /messages status=%d body=%s", recorder.Code, recorder.Body.String())
	}
	if err := os.WriteFile(output, recorder.Body.Bytes(), 0o600); err != nil {
		t.Fatal(err)
	}
}
