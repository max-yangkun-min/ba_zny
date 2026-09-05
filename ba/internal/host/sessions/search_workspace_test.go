package sessions

import (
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
	resolved, ok := resolveSessionWorkspaceWithProductionRoot(workspace, session, filepath.Join(t.TempDir(), "missing"))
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
