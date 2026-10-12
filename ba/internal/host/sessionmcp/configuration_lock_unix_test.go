//go:build !windows

package sessionmcp

import (
	"context"
	"database/sql"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestConfigurationReaderWaitsForCompleteMCPPublication(t *testing.T) {
	workspace := t.TempDir()
	root := filepath.Join(workspace, ".resource-meta", "session")
	if err := os.MkdirAll(root, 0700); err != nil {
		t.Fatal(err)
	}
	write := func(name, value string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(root, name), []byte(value), 0600); err != nil {
			t.Fatal(err)
		}
	}
	write("mcp-sources.json", `[{"id":"pa","url":"https://new.example/mcp"}]`)
	write("mcp-credentials.json", `{"pa":"old-secret"}`)
	writer, err := os.OpenFile(filepath.Join(root, "configuration.lock"), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer writer.Close()
	if err := unix.Flock(int(writer.Fd()), unix.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", filepath.Join(workspace, "state.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, statement := range []string{`CREATE TABLE users(id TEXT,org_id TEXT)`, `CREATE TABLE sessions(id TEXT,user_id TEXT,plugin_selection TEXT)`, `INSERT INTO users VALUES('alice','org')`, `INSERT INTO sessions VALUES('session','alice','[]')`} {
		if _, err := db.Exec(statement); err != nil {
			t.Fatal(err)
		}
	}
	store := &Store{DB: db, Workspace: workspace}
	result := make(chan Admission, 1)
	failure := make(chan error, 1)
	go func() {
		admitted, err := store.Admit(context.Background(), Identity{UserID: "alice", SessionID: "session"}, "session:pa", WebPurpose)
		if err != nil {
			failure <- err
			return
		}
		result <- admitted
	}()
	select {
	case sources := <-result:
		t.Fatalf("read uncommitted configuration: %#v", sources)
	case err := <-failure:
		t.Fatal(err)
	case <-time.After(50 * time.Millisecond):
	}
	write("mcp-credentials.json", `{"pa":"new-secret"}`)
	if err := unix.Flock(int(writer.Fd()), unix.LOCK_UN); err != nil {
		t.Fatal(err)
	}
	select {
	case sources := <-result:
		if sources.URL != "https://new.example/mcp" || sources.BearerToken != "new-secret" {
			t.Fatalf("torn snapshot: %#v", sources)
		}
	case err := <-failure:
		t.Fatal(err)
	case <-time.After(time.Second):
		t.Fatal("reader did not resume after commit")
	}
}
