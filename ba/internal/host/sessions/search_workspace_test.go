package sessions

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func searchSession(id, userID, workspacePath string) Session {
	return Session{
		ID:            id,
		UserID:        &userID,
		WorkspacePath: &workspacePath,
	}
}

func TestResolveSessionWorkspaceMapsProductionContainerPath(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	root := filepath.Join(production, "1", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	session := searchSession("s1", "1", "/root/智能助手工作空间/s1")
	resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, production)
	if !ok || resolved != root {
		t.Fatalf("resolved=%q ok=%v want=%q", resolved, ok, root)
	}
}

func TestResolveSessionWorkspaceDiscoversUniqueProductionHome(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	root := filepath.Join(production, "42", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	session := searchSession("s1", "oauth|alice", "/root/智能助手工作空间/s1")
	resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, production)
	if !ok || resolved != root {
		t.Fatalf("resolved=%q ok=%v want=%q", resolved, ok, root)
	}
}

func TestResolveSessionWorkspaceDoesNotDiscoverAnotherHomeForNumericOwner(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	otherRoot := filepath.Join(production, "42", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(otherRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	// The session's numeric owner is authoritative.  If that directory is
	// absent, a matching path below another numeric home must not be selected.
	session := searchSession("s1", "1", "/root/智能助手工作空间/s1")
	if resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, production); ok || resolved != "" {
		t.Fatalf("another user's production home was accepted: %q ok=%v", resolved, ok)
	}
}

func TestResolveSessionOwnerMapsNumericOAuthIDBeforeProductionPaths(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	wrong := filepath.Join(production, "123", searchAgentWorkspaceDir, "s1")
	want := filepath.Join(production, "42", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(wrong, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(want, 0o755); err != nil {
		t.Fatal(err)
	}
	owner := "123"
	session := searchSession("s1", owner, "/root/智能助手工作空间/s1")
	resolved, err := ResolveSessionOwner(context.Background(), session, func(_ context.Context, got string) (string, error) {
		if got != owner {
			t.Fatalf("resolver owner=%q want=%q", got, owner)
		}
		return "42", nil
	})
	if err != nil {
		t.Fatal(err)
	}
	root, ok := resolveSessionWorkspaceWithProductionRoot(workspace, resolved, production)
	if !ok || root != want {
		t.Fatalf("resolved=%q ok=%v want=%q", root, ok, want)
	}
	home, ok := resolveSessionUserHomeWithProductionRoot(workspace, resolved, production)
	if !ok || home != filepath.Join(production, "42") {
		t.Fatalf("home=%q ok=%v want=%q", home, ok, filepath.Join(production, "42"))
	}
}

func TestStrictProductionWorkspaceDoesNotFallbackToLocalHome(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	local := filepath.Join(workspace, searchLocalUsersDirectory, "42", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(local, 0o755); err != nil {
		t.Fatal(err)
	}
	owner := "42"
	session := searchSession("s1", owner, "/root/智能助手工作空间/s1")
	if resolved, ok := resolveSessionWorkspaceWithProductionRootMode(workspace, session, production, true); ok || resolved != "" {
		t.Fatalf("strict resolver fell back to local home: %q ok=%v", resolved, ok)
	}
	_, ok, err := ResolveSessionUserHomeWithResolver(context.Background(), workspace, session, func(context.Context, string) (string, error) {
		return "", errors.New("Blade OS unavailable")
	}, true)
	if err == nil || ok {
		t.Fatalf("mapping failure was not fail-closed: ok=%v err=%v", ok, err)
	}
}

func TestResolverAwareLocalModeLeavesPersistentHomeUnregistered(t *testing.T) {
	workspace := t.TempDir()
	owner := "123"
	session := searchSession("s1", owner, "/root/智能助手工作空间/s1")
	local := filepath.Join(workspace, searchLocalUsersDirectory, owner, searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(local, 0o755); err != nil {
		t.Fatal(err)
	}
	called := false
	resolver := func(context.Context, string) (string, error) {
		called = true
		return owner, nil
	}
	got, ok, err := ResolveSessionWorkspaceWithResolver(
		context.Background(), workspace, session, resolver, false,
	)
	if err != nil || !ok || got != local {
		t.Fatalf("workspace=%q ok=%v err=%v want %q", got, ok, err, local)
	}
	called = false
	home, ok, err := ResolveSessionUserHomeWithResolver(
		context.Background(), workspace, session, resolver, false,
	)
	if err != nil || ok || home != "" {
		t.Fatalf("home=%q ok=%v err=%v; local mode must keep .root fallback", home, ok, err)
	}
	if called {
		t.Fatal("local user-home lookup must not invoke the authoritative resolver")
	}
}

func TestResolverAwareProductionModeKeepsOwnerlessSessionLocal(t *testing.T) {
	workspace := t.TempDir()
	session := searchSession("s1", "", "")
	if _, ok, err := ResolveSessionUserHomeWithResolver(
		context.Background(), workspace, session,
		func(context.Context, string) (string, error) {
			t.Fatal("ownerless session must not invoke the owner resolver")
			return "", nil
		}, true,
	); err != nil || ok {
		t.Fatalf("ownerless home=%v ok=%v; want local fallback", err, ok)
	}
}

func TestResolveSessionWorkspaceUsesSanitizedLocalUserHome(t *testing.T) {
	workspace := t.TempDir()
	userID := "alice@example.com"
	root := filepath.Join(workspace, "users", "alice-example.com", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	// A local deployment may still persist the container-visible path even
	// though no /opt/box files mount exists.
	session := searchSession("s1", userID, "/root/智能助手工作空间/s1")
	resolved, ok := ResolveSessionWorkspace(workspace, session)
	if !ok || resolved != root {
		t.Fatalf("resolved=%q ok=%v want=%q", resolved, ok, root)
	}
}

func TestResolveSessionWorkspaceAcceptsExistingHostPath(t *testing.T) {
	workspace := t.TempDir()
	hostRoot := filepath.Join(t.TempDir(), "host-workspace")
	if err := os.Mkdir(hostRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	session := searchSession("s1", "alice", hostRoot)
	resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, filepath.Join(t.TempDir(), "missing"))
	if !ok || resolved != hostRoot {
		t.Fatalf("resolved=%q ok=%v want=%q", resolved, ok, hostRoot)
	}
	linkedRoot := filepath.Join(t.TempDir(), "linked-workspace")
	if err := os.Mkdir(linkedRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(t.TempDir(), "workspace-link")
	if err := os.Symlink(linkedRoot, link); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	session.WorkspacePath = &link
	resolved, ok = resolveSessionWorkspaceWithProductionRoot(workspace, session, filepath.Join(t.TempDir(), "missing"))
	if !ok || resolved != link {
		t.Fatalf("symlink workspace resolved=%q ok=%v want=%q", resolved, ok, link)
	}
}

func TestResolveSessionWorkspaceTreatsEmptyPersistedPathAsDefault(t *testing.T) {
	workspace := t.TempDir()
	userID := "alice@example.com"
	root := filepath.Join(workspace, "users", "alice-example.com", searchAgentWorkspaceDir, "s1")
	if err := os.MkdirAll(root, 0o755); err != nil {
		t.Fatal(err)
	}
	empty := "  "
	session := Session{ID: "s1", UserID: &userID, WorkspacePath: &empty}
	resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, filepath.Join(t.TempDir(), "missing"))
	if !ok || resolved != root {
		t.Fatalf("resolved=%q ok=%v want=%q", resolved, ok, root)
	}
}

func TestResolveSessionWorkspaceRejectsMissingSymlinkAndTraversal(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	if err := os.MkdirAll(production, 0o755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(production, "1")); err != nil {
		t.Skipf("symlink unavailable: %v", err)
	}
	for _, tc := range []struct {
		name string
		id   string
		path string
	}{
		{name: "symlink production home", id: "1", path: "/root/智能助手工作空间/s1"},
		{name: "missing", id: "1", path: "/root/智能助手工作空间/s1"},
		{name: "session traversal", id: "../outside", path: "/root/智能助手工作空间/../outside"},
		{name: "absolute traversal", id: "s1", path: filepath.Join(workspace, "..", "outside")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			session := searchSession(tc.id, "1", tc.path)
			if resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, production); ok || resolved != "" {
				t.Fatalf("unsafe workspace accepted: %q ok=%v", resolved, ok)
			}
		})
	}
}

func TestResolveSessionWorkspaceRejectsAmbiguousProductionDiscovery(t *testing.T) {
	workspace := t.TempDir()
	production := filepath.Join(t.TempDir(), "users")
	for _, user := range []string{"1", "2"} {
		if err := os.MkdirAll(filepath.Join(production, user, searchAgentWorkspaceDir, "s1"), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	session := searchSession("s1", "oauth|alice", "/root/智能助手工作空间/s1")
	if resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, production); ok || resolved != "" {
		t.Fatalf("ambiguous production home accepted: %q ok=%v", resolved, ok)
	}
}

func TestAnonymousWorkspaceRemainsLocalWithBladeOSConfigured(t *testing.T) {
	root := t.TempDir()
	id := "00112233-4455-4677-8899-aabbccddeeff"
	owner := "anonymous-" + id
	home := filepath.Join(root, "users", owner)
	path := filepath.Join(home, "智能助手工作空间", id)
	if err := os.MkdirAll(path, 0700); err != nil {
		t.Fatal(err)
	}
	runtime := "/root/智能助手工作空间/" + id
	row := Session{ID: id, UserID: &owner, WorkspacePath: &runtime}
	resolver := func(context.Context, string) (string, error) {
		t.Fatal("anonymous identity sent to Blade OS")
		return "", nil
	}
	got, ok, err := ResolveSessionWorkspaceWithResolver(context.Background(), root, row, resolver, true)
	if err != nil || !ok || got != path {
		t.Fatalf("got=%s ok=%v err=%v", got, ok, err)
	}
	got, ok, err = ResolveSessionUserHomeWithResolver(context.Background(), root, row, resolver, true)
	if err != nil || !ok || got != home {
		t.Fatalf("home=%s ok=%v err=%v", got, ok, err)
	}
}
