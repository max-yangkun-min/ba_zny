package packevents

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/blade-hq/blade-agent/ba/internal/db"
	"github.com/blade-hq/blade-agent/ba/internal/pack"
	"github.com/blade-hq/blade-agent/ba/internal/packstate"
)

// Exercise the actual empty SQLite startup (create_all -> stamp(head)), then
// generate a credential using the Go implementation that consumes that schema.
func TestHookKeyAfterFreshSQLiteStartup(t *testing.T) {
	python := os.Getenv("PACK_TEST_PYTHON")
	if python == "" {
		t.Skip("set PACK_TEST_PYTHON to the repository venv Python")
	}
	workspace := t.TempDir()
	path := filepath.Join(workspace, ".sessions.db")
	command := exec.Command(python, "-c", `from pathlib import Path
import sys
from blade_agent.host.db import prepare_sqlite_schema
prepare_sqlite_schema(Path(sys.argv[1]))
`, path)
	root, err := filepath.Abs("../../..")
	if err != nil {
		t.Fatal(err)
	}
	command.Dir = root
	// The supplied venv can belong to another worktree; import this checkout.
	command.Env = append(os.Environ(), "PYTHONPATH="+strings.Join([]string{
		filepath.Join(root, "core", "src"), filepath.Join(root, "host", "src"), filepath.Join(root, "server", "src"),
	}, string(os.PathListSeparator)))
	if output, err := command.CombinedOutput(); err != nil {
		t.Fatalf("SQLite startup: %v\n%s", err, output)
	}
	database, err := db.Open(context.Background(), db.Options{Workspace: workspace})
	if err != nil {
		t.Fatal(err)
	}
	defer database.Close()
	var revision string
	if err = database.QueryRow(`SELECT version_num FROM alembic_version`).Scan(&revision); err != nil || revision != db.RequiredRevision {
		t.Fatal(revision, err)
	}
	var exists int
	if err = database.QueryRow(`SELECT count(*) FROM sqlite_master WHERE type='table' AND name='pack_hook_key'`).Scan(&exists); err != nil || exists != 1 {
		t.Fatal("fresh startup did not create pack_hook_key", exists, err)
	}
	packs, err := pack.New(database, false, "../../..")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err = packs.SavePlatform(ctx, "unit", []byte(`{"name":"unit","kind":"unit","title":"单位","miniapps":[{"name":"case-desk","open":true}]}`), nil); err != nil {
		t.Fatal(err)
	}
	s := Store{Store: packstate.Store{DB: database, Packs: packs}}
	key, err := s.RotateHookKey(ctx, "u", "case-desk")
	if err != nil || len(key) != 43 {
		t.Fatal("fresh database cannot generate hook key", err)
	}
	if err = s.CheckHookKey(ctx, "case-desk", key); err != nil {
		t.Fatal(err)
	}
}
