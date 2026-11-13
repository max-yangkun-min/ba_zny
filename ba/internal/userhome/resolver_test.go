package userhome

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func bladeOS(t *testing.T, handler http.HandlerFunc) *httptest.Server {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	return server
}

func answering(t *testing.T, payload string, calls *atomic.Int64) *httptest.Server {
	t.Helper()
	return bladeOS(t, func(w http.ResponseWriter, r *http.Request) {
		if calls != nil {
			calls.Add(1)
		}
		if r.URL.Path != "/api/v1/internal/resolve-user" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		if r.URL.Query().Get("sub") == "" {
			t.Error("missing sub")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(payload))
	})
}

// Without Blade OS the subject is the id and the home sits under the local
// workspace, which is what development and tests rely on.
func TestLocalLayoutUsesTheSubject(t *testing.T) {
	resolver, err := New(Options{Workspace: "/workspace"})
	if err != nil {
		t.Fatal(err)
	}
	home, err := resolver.Home(context.Background(), "user@example.com")
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join("/workspace", "users", "user-example.com")
	if home != want {
		t.Fatalf("home=%q want %q", home, want)
	}
}

// The sanitised name must stay a single path segment: a subject containing a
// slash or dot-dot would otherwise escape the users directory.
func TestLocalNameStaysOneSegment(t *testing.T) {
	resolver, _ := New(Options{Workspace: "/workspace"})
	for _, subject := range []string{"../../etc/passwd", "a/b", ".hidden"} {
		home, err := resolver.Home(context.Background(), subject)
		if err != nil {
			t.Fatal(err)
		}
		relative := filepath.Clean(home)
		if filepath.Dir(relative) != filepath.Join("/workspace", "users") {
			t.Fatalf("subject %q escaped: %q", subject, home)
		}
	}
}

// A Blade OS deployment resolves through the service and joins the files mount.
func TestBladeOSResolvesTheNumericID(t *testing.T) {
	var calls atomic.Int64
	server := answering(t, `{"user_id":"4821"}`, &calls)
	resolver, err := New(Options{
		FilesRoot: "/opt/box/files/users",
		OSBaseURL: server.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	home, err := resolver.Home(context.Background(), "casdoor-subject")
	if err != nil {
		t.Fatal(err)
	}
	if home != "/opt/box/files/users/4821" {
		t.Fatalf("home=%q", home)
	}
}

// The id is cached: one lookup serves every later call. A miss is not cached —
// a timeout must not turn into minutes of "files are not ready".
func TestIDIsCachedButFailuresAreNot(t *testing.T) {
	var calls atomic.Int64
	failing := true
	server := bladeOS(t, func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		if failing {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"user_id":"99"}`))
	})
	resolver, err := New(Options{FilesRoot: "/files", OSBaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = resolver.UserID(context.Background(), "sub"); err == nil {
		t.Fatal("expected the first lookup to fail")
	}
	failing = false
	first, err := resolver.UserID(context.Background(), "sub")
	if err != nil {
		t.Fatalf("retry after failure: %v", err)
	}
	before := calls.Load()
	for i := 0; i < 3; i++ {
		again, err := resolver.UserID(context.Background(), "sub")
		if err != nil || again != first {
			t.Fatalf("cached lookup: %q %v", again, err)
		}
	}
	if calls.Load() != before {
		t.Fatalf("cached id still hit Blade OS: %d -> %d", before, calls.Load())
	}
}

// Blade OS has answered with both a string and a number. Rejecting either form
// turns a working deployment into "user files are not ready".
func TestAcceptsStringAndNumberIDs(t *testing.T) {
	for _, payload := range []string{`{"user_id":"7"}`, `{"user_id":7}`} {
		resolver, err := New(Options{FilesRoot: "/files", OSBaseURL: answering(t, payload, nil).URL})
		if err != nil {
			t.Fatal(err)
		}
		home, err := resolver.Home(context.Background(), "sub")
		if err != nil {
			t.Fatalf("%s: %v", payload, err)
		}
		if home != "/files/7" {
			t.Fatalf("%s -> home=%q", payload, home)
		}
	}
}

// A capability subject is a delegated session, not a person: it must not be
// sent to Blade OS as if it had an account there, and its files stay in the local
// workspace layout rather than under the Blade OS files mount.
func TestCapabilitySubjectIsNotLookedUp(t *testing.T) {
	var calls atomic.Int64
	server := answering(t, `{"user_id":"1"}`, &calls)
	resolver, err := New(Options{
		FilesRoot: "/files",
		Workspace: "/workspace",
		OSBaseURL: server.URL,
	})
	if err != nil {
		t.Fatal(err)
	}
	// The prefix and UUID shape are what sessioncap.OwnerPrefix recognises.
	subject := "anonymous-3f2504e0-4f89-41d3-9a0c-0305e82c3301"
	if _, err := resolver.UserID(context.Background(), subject); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 0 {
		t.Fatalf("capability subject reached Blade OS %d times", calls.Load())
	}
	home, err := resolver.Home(context.Background(), subject)
	if err != nil {
		t.Fatal(err)
	}
	// Blade OS is configured, but this subject has no account there: its home is
	// the local workspace layout, not the files mount.
	if want := filepath.Join("/workspace", "users", subject); home != want {
		t.Fatalf("capability home=%q want %q", home, want)
	}
}

func TestEmptySubjectIsRejected(t *testing.T) {
	resolver, _ := New(Options{Workspace: "/workspace"})
	if _, err := resolver.Home(context.Background(), "  "); err == nil {
		t.Fatal("expected an error for an empty subject")
	}
}

// A malformed Blade OS answer is an error, not a silently empty id that would
// resolve every user to the same directory.
func TestMalformedAnswerIsRejected(t *testing.T) {
	// The last two are path escapes: the id becomes the final segment of the
	// files directory, so a non-numeric value must fail closed rather than be
	// passed through to filepath.Join.
	for _, payload := range []string{
		`{}`, `{"user_id":null}`, `{"user_id":""}`, `not json`,
		`{"user_id":"../other-user"}`, `{"user_id":"7/../../etc"}`,
	} {
		resolver, err := New(Options{FilesRoot: "/files", OSBaseURL: answering(t, payload, nil).URL})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := resolver.UserID(context.Background(), "sub"); err == nil {
			t.Fatalf("%s: expected an error", payload)
		}
	}
}

func TestServiceURLValidation(t *testing.T) {
	for _, raw := range []string{"ftp://os", "http://user:pw@os", "http://os?x=1", "://os"} {
		if _, err := New(Options{OSBaseURL: raw}); err == nil {
			t.Fatalf("%q should be rejected", raw)
		}
	}
}

var _ = json.Valid
