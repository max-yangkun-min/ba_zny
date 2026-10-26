package sessionmcp

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLocalConnectorSnapshotIsolationAndUpdates(t *testing.T) {
	ctx := context.Background()
	base := t.TempDir()
	homes := filepath.Join(base, "homes")
	builtin := filepath.Join(base, "builtin")
	fixture := "../../../../tests/fixtures/connectors/erpnext"
	for _, destination := range []string{filepath.Join(homes, "alice", ".blade/connectors/erpnext"), filepath.Join(builtin, "erpnext")} {
		if err := os.CopyFS(destination, os.DirFS(fixture)); err != nil {
			t.Fatal(err)
		}
	}
	c := &LocalConnectors{BuiltinRoot: builtin, CacheRoot: filepath.Join(base, "cache"), UserHome: func(_ context.Context, user string) (string, error) { return filepath.Join(homes, user), nil }}
	items, err := c.List(ctx, "alice")
	if err != nil || len(items) != 2 {
		t.Fatalf("catalog=%+v err=%v", items, err)
	}
	bob, err := c.List(ctx, "bob")
	if err != nil || len(bob) != 1 || bob[0].Source != "builtin" {
		t.Fatal("another user's package discovered", bob, err)
	}
	name := "connector.personal.erpnext"
	first, err := c.Resolve(ctx, "alice", name)
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(homes, "alice", ".blade/connectors/erpnext/server.py")
	data, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(file, append(data, []byte("\n# updated\n")...), 0600); err != nil {
		t.Fatal(err)
	}
	next, err := c.Resolve(ctx, "alice", name)
	if err != nil || first.Digest == next.Digest || first.Root == next.Root {
		t.Fatal("updated code reused old package", next, err)
	}
	snapshot, err := os.ReadFile(filepath.Join(first.Root, "server.py"))
	if err != nil || string(snapshot) != string(data) {
		t.Fatal("running snapshot mutated", err)
	}
	if _, err := c.Resolve(ctx, "bob", name); err == nil {
		t.Fatal("cross-user package resolved")
	}
	if err := os.Symlink(file, filepath.Join(homes, "alice", ".blade/connectors/erpnext/secret-link")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resolve(ctx, "alice", name); err == nil {
		t.Fatal("symlink packaged")
	}
	if err := os.Symlink(filepath.Join(homes, "alice", ".blade/connectors/erpnext"), filepath.Join(builtin, "alias")); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Resolve(ctx, "alice", "connector.builtin.alias"); err == nil {
		t.Fatal("package directory symlink accepted")
	}
	for _, invalid := range []string{"connector.personal../erpnext", "connector.elsewhere.erpnext", "connector.personal...", "erpnext"} {
		if _, err := c.Resolve(ctx, "alice", invalid); err == nil {
			t.Fatalf("invalid name accepted: %s", invalid)
		}
	}
}

func TestConnectorNamespacesAndLongSlugs(t *testing.T) {
	for _, name := range []string{"connector.crm", "salesforce", "connector.other.example", "connector.personal.", "connector.personal..."} {
		if ValidConnectorName(name) {
			t.Fatalf("accepted non-connector %q", name)
		}
	}
	if IsLocalConnector("connector.crm") {
		t.Fatal("ordinary store name hijacked")
	}
	for _, prefix := range []string{"connector.personal.", "connector.builtin."} {
		if !ValidConnectorName(prefix + strings.Repeat("a", 64)) {
			t.Fatal("valid slug rejected")
		}
		if ValidConnectorName(prefix + strings.Repeat("a", 65)) {
			t.Fatal("oversized slug accepted")
		}
	}
}

func TestConnectorListSurfacesCacheFailureAndReusesSnapshot(t *testing.T) {
	base := t.TempDir()
	builtin := filepath.Join(base, "builtin")
	if err := os.CopyFS(filepath.Join(builtin, "erpnext"), os.DirFS("../../../../tests/fixtures/connectors/erpnext")); err != nil {
		t.Fatal(err)
	}
	// Invalid declarations stay local to one entry.
	if err := os.MkdirAll(filepath.Join(builtin, "broken"), 0700); err != nil {
		t.Fatal(err)
	}
	c := &LocalConnectors{BuiltinRoot: builtin, CacheRoot: filepath.Join(base, "cache"), UserHome: func(context.Context, string) (string, error) { return filepath.Join(base, "home"), nil }}
	first, err := c.List(context.Background(), "alice")
	if err != nil || len(first) != 1 {
		t.Fatalf("first=%v %v", first, err)
	}
	info, err := os.Stat(first[0].Root)
	if err != nil {
		t.Fatal(err)
	}
	second, err := c.List(context.Background(), "alice")
	if err != nil || len(second) != 1 || second[0].Root != first[0].Root {
		t.Fatalf("second=%v %v", second, err)
	}
	after, err := os.Stat(second[0].Root)
	if err != nil {
		t.Fatal(err)
	}
	if !os.SameFile(info, after) {
		t.Fatal("snapshot replaced instead of reused")
	}
	// A regular file at the cache root produces a deterministic operational error,
	// independent of root privileges or host permission semantics.
	blocker := filepath.Join(base, "blocked")
	if err := os.WriteFile(blocker, []byte("blocked"), 0600); err != nil {
		t.Fatal(err)
	}
	c.CacheRoot = blocker
	if _, err := c.List(context.Background(), "alice"); err == nil {
		t.Fatal("cache error hidden as empty list")
	}
}

func TestStorePluginsKeepIgnoringConnectorExtension(t *testing.T) {
	root := t.TempDir()
	if err := os.CopyFS(root, os.DirFS("../../../../tests/fixtures/connectors/erpnext")); err != nil {
		t.Fatal(err)
	}
	ordinary, err := LoadPackage(root, "erpnext")
	if err != nil {
		t.Fatal(err)
	}
	if ordinary.Connector != nil {
		t.Fatal("ordinary store plugin acquired local connector semantics")
	}
	local, err := LoadConnectorPackage(root, "erpnext")
	if err != nil || local.Connector == nil {
		t.Fatal("local source lost connector contract", err)
	}
}

func TestConnectorEntryBudgetRejectsBeforeCacheMaterialization(t *testing.T) {
	base := t.TempDir()
	builtin := filepath.Join(base, "builtin")
	source := filepath.Join(builtin, "erpnext")
	if err := os.CopyFS(source, os.DirFS("../../../../tests/fixtures/connectors/erpnext")); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxConnectorEntries; i++ {
		if err := os.Mkdir(filepath.Join(source, fmt.Sprintf("empty-%04d", i)), 0700); err != nil {
			t.Fatal(err)
		}
	}
	c := &LocalConnectors{BuiltinRoot: builtin, CacheRoot: filepath.Join(base, "cache")}
	if _, err := c.Resolve(context.Background(), "alice", "connector.builtin.erpnext"); err == nil {
		t.Fatal("unbounded inode tree accepted")
	}
	if _, err := os.Stat(c.CacheRoot); !os.IsNotExist(err) {
		t.Fatal("entry budget applied after cache copying", err)
	}
}

func TestConnectorRootEntryBudgetCountsInvalidFiles(t *testing.T) {
	home := t.TempDir()
	directory := filepath.Join(home, ".blade", "connectors")
	if err := os.MkdirAll(directory, 0700); err != nil {
		t.Fatal(err)
	}
	for i := 0; i <= maxConnectorEntries; i++ {
		if err := os.WriteFile(filepath.Join(directory, fmt.Sprintf("invalid_file_%04d", i)), nil, 0600); err != nil {
			t.Fatal(err)
		}
	}
	c := &LocalConnectors{CacheRoot: filepath.Join(home, "cache"), UserHome: func(context.Context, string) (string, error) { return home, nil }}
	if _, err := c.List(context.Background(), "alice"); err == nil {
		t.Fatal("unbounded invalid root entries accepted")
	}
	if _, err := os.Stat(c.CacheRoot); !os.IsNotExist(err) {
		t.Fatal("invalid root created cache", err)
	}
}

func TestConnectorBudgetIsSharedAcrossPackagesAndCopyPasses(t *testing.T) {
	base := t.TempDir()
	parent, err := os.OpenRoot(base)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()
	for _, name := range []string{"one", "two"} {
		if err := parent.Mkdir(name, 0700); err != nil {
			t.Fatal(err)
		}
		if err := parent.WriteFile(name+"/payload", make([]byte, 1024), 0600); err != nil {
			t.Fatal(err)
		}
	}
	budget := newConnectorBudget()
	budget.bytes = 2500
	first, err := parent.OpenRoot("one")
	if err != nil {
		t.Fatal(err)
	}
	defer first.Close()
	if _, err := connectorFilesWithBudget(context.Background(), first, "", budget); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(base, "copy")
	if err := os.Mkdir(target, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := connectorFilesWithBudget(context.Background(), first, target, budget); err != nil {
		t.Fatal(err)
	}
	second, err := parent.OpenRoot("two")
	if err != nil {
		t.Fatal(err)
	}
	defer second.Close()
	target2 := filepath.Join(base, "copy2")
	if err := os.Mkdir(target2, 0700); err != nil {
		t.Fatal(err)
	}
	if _, err := connectorFilesWithBudget(context.Background(), second, target2, budget); !errors.Is(err, errConnectorBudget) {
		t.Fatal("fresh package escaped shared budget", err)
	}
	if _, err := os.Stat(filepath.Join(target2, "payload")); !os.IsNotExist(err) {
		t.Fatal("over-budget payload materialized", err)
	}
}

func TestConnectorPayloadReservesRuntimeArchiveHeadroom(t *testing.T) {
	base := t.TempDir()
	for _, name := range []string{"one", "two"} {
		f, err := os.Create(filepath.Join(base, name))
		if err != nil {
			t.Fatal(err)
		}
		err = f.Truncate(25 << 20)
		closeErr := f.Close()
		if err != nil || closeErr != nil {
			t.Fatal(err, closeErr)
		}
	}
	root, err := os.OpenRoot(base)
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if _, err := connectorFiles(context.Background(), root, ""); err == nil {
		t.Fatal("payload consumed runtime tar headroom")
	}
}
