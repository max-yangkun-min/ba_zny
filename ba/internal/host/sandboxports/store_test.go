package sandboxports

import (
	"context"
	"database/sql"
	"testing"

	_ "modernc.org/sqlite"
)

func fixture(t *testing.T) *Store {
	t.Helper()
	database, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = database.Close() })
	if _, err := database.Exec(`CREATE TABLE sandbox_port_pool(
		host_id TEXT NOT NULL, host_port INTEGER NOT NULL, user_id TEXT,
		allocated_at REAL, released_at REAL, PRIMARY KEY(host_id, host_port))`); err != nil {
		t.Fatal(err)
	}
	for _, row := range []struct {
		host string
		port int
		user any
	}{
		{"host-a", 30001, "user-1"},
		{"host-a", 30002, "user-1"},
		{"host-a", 30003, "user-2"},
		{"host-b", 30004, "user-1"},
		{"host-a", 30005, nil},
	} {
		if _, err := database.Exec(
			`INSERT INTO sandbox_port_pool(host_id,host_port,user_id) VALUES(?,?,?)`,
			row.host, row.port, row.user); err != nil {
			t.Fatal(err)
		}
	}
	return &Store{DB: database, HostID: "host-a"}
}

// The membership rule is exactly the Python pool's list_user_block filter —
// host and user — so a port published for another user, or for the same user on
// another machine, is not this user's port.
func TestOwnsPort(t *testing.T) {
	store := fixture(t)
	for name, tc := range map[string]struct {
		user string
		port int
		want bool
	}{
		"own port":                {"user-1", 30001, true},
		"second port in block":    {"user-1", 30002, true},
		"another user's port":     {"user-1", 30003, false},
		"same user, another host": {"user-1", 30004, false},
		"unallocated port":        {"user-1", 30005, false},
		"unknown port":            {"user-1", 39999, false},
		"empty user":              {"", 30001, false},
		"port below range":        {"user-1", 0, false},
		"port above range":        {"user-1", 70000, false},
	} {
		t.Run(name, func(t *testing.T) {
			owns, err := store.OwnsPort(context.Background(), tc.user, tc.port)
			if err != nil {
				t.Fatal(err)
			}
			if owns != tc.want {
				t.Fatalf("OwnsPort(%q, %d) = %v, want %v", tc.user, tc.port, owns, tc.want)
			}
		})
	}
}

// An out-of-range port must not reach the database: the caller's port comes
// straight from the URL.
func TestOwnsPortRejectsOutOfRangeWithoutQuerying(t *testing.T) {
	store := fixture(t)
	store.DB.Close()
	for _, port := range []int{0, -1, 65536} {
		if owns, err := store.OwnsPort(context.Background(), "user-1", port); owns || err != nil {
			t.Fatalf("port %d: owns=%v err=%v, want false and no query", port, owns, err)
		}
	}
}

func TestResolveHostIDPrefersConfiguration(t *testing.T) {
	t.Setenv("BLADE_AGENT_HOST_ID", "  configured-host  ")
	if got := ResolveHostID(); got != "configured-host" {
		t.Fatalf("host id = %q, want the trimmed configured value", got)
	}
	t.Setenv("BLADE_AGENT_HOST_ID", "   ")
	if got := ResolveHostID(); got == "" || got == "   " {
		t.Fatalf("host id = %q, want the hostname when the variable is blank", got)
	}
}
