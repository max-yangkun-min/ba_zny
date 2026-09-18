package workspace

import (
	"archive/zip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func testResolver(t *testing.T) (Resolver, string) {
	t.Helper()
	root := t.TempDir()
	session := "session-a"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	return Resolver{Root: root}, session
}

func TestResolverFollowsTrustedSessionWorkspaceRootSymlink(t *testing.T) {
	root := t.TempDir()
	session := "session-link"
	groupWorkspace := filepath.Join(root, "group", "workspace")
	if err := os.MkdirAll(groupWorkspace, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(groupWorkspace, "shared.txt"), []byte("shared"), 0o600); err != nil {
		t.Fatal(err)
	}
	sessionParent := filepath.Join(root, session)
	if err := os.MkdirAll(sessionParent, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(groupWorkspace, filepath.Join(sessionParent, "workspace")); err != nil {
		t.Fatal(err)
	}
	pinned, err := OpenTrustedRoot(filepath.Join(sessionParent, "workspace"))
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	items, err := r.List(context.Background(), session, ".")
	if err != nil {
		t.Fatalf("list through trusted root symlink: %v", err)
	}
	if len(items) != 1 || items[0].Name != "shared.txt" {
		t.Fatalf("items=%+v", items)
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, "shared.txt")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	content, err := io.ReadAll(f)
	if err != nil || string(content) != "shared" {
		t.Fatalf("content=%q err=%v", content, err)
	}
}

func TestResolverClosesOwnedTrustedSessionWorkspacePin(t *testing.T) {
	root := t.TempDir()
	session := "session-owned-pin"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	var callbackPin *PinnedRoot
	r := Resolver{
		Root: root,
		OwnedTrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			var err error
			callbackPin, err = OpenTrustedRoot(workspaceRoot)
			return callbackPin, err
		},
	}
	if _, err := r.List(context.Background(), session, "."); err != nil {
		t.Fatalf("list with owned pin: %v", err)
	}
	if callbackPin == nil || callbackPin.file != nil {
		t.Fatal("resolver did not close callback-owned pin")
	}
}

func TestResolverRejectsUntrustedRootSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "session-untrusted-link"
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "passwd"), []byte("outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	sessionRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Dir(sessionRoot), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, sessionRoot); err != nil {
		t.Fatal(err)
	}
	_, _, _, err := (Resolver{Root: root}).OpenRegular(context.Background(), session, "passwd")
	if !errors.Is(err, ErrSymlink) {
		t.Fatalf("untrusted root symlink err=%v, want ErrSymlink", err)
	}
}

func TestPinnedTrustedRootSurvivesWorkspacePathReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("descriptor replacement fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "session-pinned"
	original := filepath.Join(root, "shared-workspace")
	outside := filepath.Join(root, "outside")
	if err := os.MkdirAll(original, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(outside, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(original, "safe.txt"), []byte("safe"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(outside, "safe.txt"), []byte("outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	sessionRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Dir(sessionRoot), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(original, sessionRoot); err != nil {
		t.Fatal(err)
	}
	pinned, err := OpenTrustedRoot(sessionRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	// Replace the canonical pathname after the authoritative manager has pinned
	// the original object. A resolver must continue from the descriptor, never
	// reopen the replacement and return its outside content.
	oldOriginal := original + ".old"
	if err := os.Rename(original, oldOriginal); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(original, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(original, "safe.txt"), []byte("outside-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root:                    root,
		SessionWorkspace:        func(context.Context, string) (string, error) { return sessionRoot, nil },
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) { return pinned, nil },
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, "safe.txt")
	if err != nil {
		t.Fatalf("open pinned root after replacement: %v", err)
	}
	defer f.Close()
	content, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "safe" {
		t.Fatalf("content=%q, want original pinned content", content)
	}
}

func TestPinnedDescendantSymlinkDoesNotUseReplacementTree(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("descriptor replacement fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "session-pinned-link"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "public.txt"), []byte("pinned-public"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "secret.txt"), []byte("pinned-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	pinned, err := OpenTrustedRoot(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()

	oldWorkspace := workspaceRoot + ".old"
	if err := os.Rename(workspaceRoot, oldWorkspace); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "secret.txt"), []byte("replacement-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("secret.txt", filepath.Join(workspaceRoot, "public.txt")); err != nil {
		t.Fatal(err)
	}

	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, "public.txt")
	if err != nil {
		t.Fatalf("open pinned descendant after replacement: %v", err)
	}
	defer f.Close()
	content, err := io.ReadAll(f)
	if err != nil {
		t.Fatal(err)
	}
	if string(content) != "pinned-public" {
		t.Fatalf("content=%q, want pinned-public", content)
	}
	items, err := r.List(context.Background(), session, ".")
	if err != nil {
		t.Fatalf("list pinned workspace after replacement: %v", err)
	}
	gotNames := make(map[string]bool, len(items))
	for _, item := range items {
		gotNames[item.Name] = true
	}
	if len(items) != 2 || !gotNames["public.txt"] || !gotNames["secret.txt"] {
		t.Fatalf("list items=%+v, want original pinned entries", items)
	}
	archivePath, _, err := r.Archive(context.Background(), session, ".")
	if err != nil {
		t.Fatalf("archive pinned workspace after replacement: %v", err)
	}
	defer os.Remove(archivePath)
	archive, err := zip.OpenReader(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	archiveNames := make(map[string]bool, len(archive.File))
	for _, file := range archive.File {
		archiveNames[file.Name] = true
	}
	if len(archive.File) != 2 || !archiveNames["public.txt"] || !archiveNames["secret.txt"] {
		t.Fatalf("archive entries=%v, want original pinned entries", archiveNames)
	}
}

func TestPinnedDescendantSymlinkFormsStayWithinRoot(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix symlink fixture")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	if err := os.MkdirAll(filepath.Join(root, "dir", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dir", "nested", "value.txt"), []byte("value"), 0o600); err != nil {
		t.Fatal(err)
	}
	links := map[string]string{
		"dir-link":   "dir",
		"chain-link": "dir-link/nested/value.txt",
		"dot-link":   "./dir/../dir/nested/value.txt",
	}
	for name, target := range links {
		if err := os.Symlink(target, filepath.Join(root, name)); err != nil {
			t.Fatal(err)
		}
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, "chain-link")
	if err != nil {
		t.Fatalf("relative symlink chain: %v", err)
	}
	data, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || string(data) != "value" {
		t.Fatalf("chain content=%q err=%v", data, readErr)
	}
	f, _, _, err = r.OpenRegular(context.Background(), session, "dot-link")
	if err != nil {
		t.Fatalf("relative symlink with ..: %v", err)
	}
	_ = f.Close()

	if err := os.Symlink("missing.txt", filepath.Join(root, "dangling")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "dangling"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("dangling symlink err=%v, want ErrSymlink", err)
	}
	if err := os.Symlink("dir/missing.txt", filepath.Join(root, "nested-dangling")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "nested-dangling"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("nested dangling symlink err=%v, want ErrSymlink", err)
	}
	if items, err := r.List(context.Background(), session, "dir-link/missing.txt"); err != nil || len(items) != 0 {
		t.Fatalf("missing child below directory symlink items=%v err=%v", items, err)
	}
	if err := os.Symlink("cycle-b", filepath.Join(root, "cycle-a")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("cycle-a", filepath.Join(root, "cycle-b")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "cycle-a"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("symlink cycle err=%v, want ErrSymlink", err)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "absolute-outside")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "absolute-outside"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("absolute escaping symlink err=%v, want ErrSymlink", err)
	}
	if err := os.Symlink(".", filepath.Join(root, "self-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("..", filepath.Join(root, "dir", "parent-dir")); err != nil {
		t.Fatal(err)
	}
	if items, err := r.List(context.Background(), session, "self-dir/missing.txt"); err != nil || len(items) != 0 {
		t.Fatalf("missing child below self symlink items=%v err=%v", items, err)
	}
	if items, err := r.List(context.Background(), session, "dir/parent-dir/missing.txt"); err != nil || len(items) != 0 {
		t.Fatalf("missing child below parent symlink items=%v err=%v", items, err)
	}
	if err := os.Symlink(filepath.Join(root, "dir", "nested", "value.txt"), filepath.Join(root, "absolute-inside")); err != nil {
		t.Fatal(err)
	}
	f, _, _, err = r.OpenRegular(context.Background(), session, "absolute-inside")
	if err != nil {
		t.Fatalf("absolute in-root symlink: %v", err)
	}
	data, readErr = io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || string(data) != "value" {
		t.Fatalf("absolute in-root symlink content=%q err=%v", data, readErr)
	}
}

func TestArchiveResolvesParentButRejectsFinalSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix symlink fixture")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	if err := os.MkdirAll(filepath.Join(root, "real", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "real", "sub", "a.txt"), []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("real", filepath.Join(root, "real-link")); err != nil {
		t.Fatal(err)
	}
	archivePath, _, err := r.Archive(context.Background(), session, "real-link/sub")
	if err != nil {
		t.Fatalf("archive through parent symlink: %v", err)
	}
	defer os.Remove(archivePath)
	archive, err := zip.OpenReader(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	if len(archive.File) != 1 || archive.File[0].Name != "a.txt" {
		t.Fatalf("archive files=%v", archive.File)
	}
	if _, _, err := r.Archive(context.Background(), session, "real-link"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("final symlink archive err=%v, want ErrSymlink", err)
	}
}

func TestSharedViewerRootNamespaceUsesSessionLocalRoot(t *testing.T) {
	root := t.TempDir()
	session := "shared-session"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Join(workspaceRoot, ".root"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, ".root", "viewer.txt"), []byte("viewer-data"), 0o600); err != nil {
		t.Fatal(err)
	}
	ownerHome := filepath.Join(t.TempDir(), "owner-home")
	if err := os.MkdirAll(ownerHome, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(ownerHome, "viewer.txt"), []byte("owner-secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		UserHome: func(context.Context, string, string) (string, error) {
			return ownerHome, nil
		},
		AllowUserHome: func(context.Context) bool { return false },
	}
	items, err := r.ListForUser(context.Background(), "viewer", session, "/root")
	if err != nil {
		t.Fatalf("shared viewer list: %v", err)
	}
	if len(items) != 1 || items[0].Name != "viewer.txt" || items[0].Path != "/root/viewer.txt" {
		t.Fatalf("items=%+v", items)
	}
	f, _, _, err := r.OpenRegularForUser(context.Background(), "viewer", session, "/root/viewer.txt")
	if err != nil {
		t.Fatalf("shared viewer read: %v", err)
	}
	data, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || string(data) != "viewer-data" {
		t.Fatalf("content=%q err=%v", data, readErr)
	}
}

func TestLocalOwnerRootNamespaceDoesNotExposeSiblingSessions(t *testing.T) {
	root := t.TempDir()
	sessionRoot := filepath.Join(root, "users", "owner", "智能助手工作空间", "session-a")
	if err := os.MkdirAll(filepath.Join(sessionRoot, ".root"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sessionRoot, ".root", "local.txt"), []byte("local"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "users", "owner", "sibling-secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		SessionWorkspace: func(context.Context, string) (string, error) {
			return sessionRoot, nil
		},
		UserHome: func(context.Context, string, string) (string, error) {
			return filepath.Join(sessionRoot, ".root"), nil
		},
		AllowUserHome: func(context.Context) bool { return true },
	}
	items, err := r.ListForUser(context.Background(), "owner", "session-a", "/root")
	if err != nil {
		t.Fatalf("local owner list: %v", err)
	}
	if len(items) != 1 || items[0].Name != "local.txt" || items[0].Path != "/root/local.txt" {
		t.Fatalf("items=%+v, want only session-local .root entry", items)
	}
}

func TestUserHomeNamespaceFailsClosedWhenPersistentResolverIsMissing(t *testing.T) {
	r, session := testResolver(t)
	r.AllowUserHome = func(context.Context) bool { return true }
	if _, err := r.ResolveForUser(context.Background(), "user-a", session, "/root/file.txt"); !errors.Is(err, ErrUserHomeMissing) {
		t.Fatalf("missing persistent user-home resolver err=%v, want ErrUserHomeMissing", err)
	}
}

func TestPinnedRootUsesFreshDirectoryEnumerationEachRequest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("descriptor enumeration fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "session-repeated"
	workspaceRoot := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspaceRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceRoot, "one.txt"), []byte("one"), 0o600); err != nil {
		t.Fatal(err)
	}
	pinned, err := OpenTrustedRoot(workspaceRoot)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	for i := 0; i < 2; i++ {
		items, listErr := r.List(context.Background(), session, ".")
		if listErr != nil || len(items) != 1 || items[0].Name != "one.txt" {
			t.Fatalf("list #%d items=%+v err=%v", i+1, items, listErr)
		}
		archivePath, _, archiveErr := r.Archive(context.Background(), session, ".")
		if archiveErr != nil {
			t.Fatalf("archive #%d err=%v", i+1, archiveErr)
		}
		archive, openErr := zip.OpenReader(archivePath)
		if openErr != nil {
			_ = os.Remove(archivePath)
			t.Fatal(openErr)
		}
		if len(archive.File) != 1 || archive.File[0].Name != "one.txt" {
			_ = archive.Close()
			_ = os.Remove(archivePath)
			t.Fatalf("archive #%d entries=%v", i+1, archive.File)
		}
		_ = archive.Close()
		_ = os.Remove(archivePath)
	}
}

func TestResolveRejectsTraversalAndOnlyAllowsCanonicalAbsoluteAlias(t *testing.T) {
	r, session := testResolver(t)
	for _, raw := range []string{"../outside", "a/../../outside", "/etc/passwd", `C:\Windows\win.ini`} {
		if _, err := r.Resolve(context.Background(), session, raw); !errors.Is(err, ErrOutsideRoot) {
			t.Errorf("Resolve(%q) err=%v, want ErrOutsideRoot", raw, err)
		}
	}
	if _, err := r.Resolve(context.Background(), session, "/root/智能助手工作空间/other/file"); !errors.Is(err, ErrUserHomeMissing) {
		t.Fatalf("missing user-home resolver err=%v", err)
	}
	got, err := r.Resolve(context.Background(), session, "/root/智能助手工作空间/"+session+"/docs/a.txt")
	if err != nil {
		t.Fatal(err)
	}
	root, _ := r.Resolve(context.Background(), session, ".")
	want := filepath.Join(root, "docs", "a.txt")
	if got != want {
		t.Fatalf("got %q want %q", got, want)
	}
}

func TestResolveAllowsNestedBladeDirectory(t *testing.T) {
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	nested := filepath.Join(root, "project", ".blade")
	if err := os.MkdirAll(nested, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nested, "config.json"), []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "project/.blade/config.json"); err != nil {
		t.Fatalf("nested .blade should be ordinary workspace content: %v", err)
	}
}

func TestUserHomeNamespaceUsesAuthenticatedResolverAndDisplayPaths(t *testing.T) {
	r, session := testResolver(t)
	home := filepath.Join(t.TempDir(), "user-home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "report.md"), []byte("# report"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.UserHome = func(_ context.Context, userID, sessionID string) (string, error) {
		if userID != "user-a" || sessionID != session {
			t.Fatalf("unexpected identity user=%q session=%q", userID, sessionID)
		}
		return home, nil
	}
	items, err := r.ListForUser(context.Background(), "user-a", session, "/root")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].Name != "report.md" || items[0].Path != "/root/report.md" {
		t.Fatalf("items=%+v", items)
	}
	if _, err := r.ResolveForUser(context.Background(), "", session, "/root/report.md"); !errors.Is(err, ErrUserHomeMissing) {
		t.Fatalf("missing authenticated user should fail closed, err=%v", err)
	}
}

func TestUserHomeWorkspaceParentIsNotMistakenForCurrentSessionAlias(t *testing.T) {
	r, session := testResolver(t)
	home := filepath.Join(t.TempDir(), "home")
	workspaceParent := filepath.Join(home, "智能助手工作空间")
	if err := os.MkdirAll(filepath.Join(workspaceParent, "other-session"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(workspaceParent, "other-session", "report.txt"), []byte("report"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.UserHome = func(_ context.Context, userID, gotSession string) (string, error) {
		if userID != "user-a" || gotSession != session {
			t.Fatalf("unexpected identity user=%q session=%q", userID, gotSession)
		}
		return home, nil
	}
	items, err := r.ListForUser(context.Background(), "user-a", session, "/root/智能助手工作空间")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 1 || items[0].Path != "/root/智能助手工作空间/other-session" {
		t.Fatalf("items=%+v", items)
	}
}

func TestUserHomeMetadataPathsRemainReadable(t *testing.T) {
	r, session := testResolver(t)
	home := filepath.Join(t.TempDir(), "home")
	worktree := filepath.Join(home, ".blade", "worktrees", "42", "abc123")
	if err := os.MkdirAll(worktree, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(worktree, "README.md"), []byte("ok"), 0o600); err != nil {
		t.Fatal(err)
	}
	r.UserHome = func(context.Context, string, string) (string, error) { return home, nil }
	items, err := r.ListForUser(context.Background(), "user-a", session, "/root/.blade/worktrees/42/abc123")
	if err != nil {
		t.Fatalf("user-home metadata path should be readable: %v", err)
	}
	if len(items) != 1 || items[0].Name != "README.md" {
		t.Fatalf("items=%+v", items)
	}
	f, _, _, err := r.OpenRegularForUser(context.Background(), "user-a", session, "/root/.blade/worktrees/42/abc123/README.md")
	if err != nil {
		t.Fatalf("open user-home metadata path: %v", err)
	}
	defer f.Close()
}

func TestCustomWorkspaceDoesNotClaimSessionAlias(t *testing.T) {
	root := t.TempDir()
	session := "session-a"
	custom := filepath.Join(root, session, "project")
	if err := os.MkdirAll(custom, 0o755); err != nil {
		t.Fatal(err)
	}
	home := filepath.Join(t.TempDir(), "home")
	if err := os.MkdirAll(filepath.Join(home, "智能助手工作空间", session), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "智能助手工作空间", session, "home.txt"), []byte("home"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		SessionWorkspace: func(context.Context, string) (string, error) { return custom, nil },
		UserHome:         func(context.Context, string, string) (string, error) { return home, nil },
	}
	if _, err := r.ResolveForUser(context.Background(), "user-a", session, "/root/智能助手工作空间/"+session+"/home.txt"); err != nil {
		t.Fatalf("custom workspace must leave canonical user-home alias available: %v", err)
	}
}

func TestListHidesInternalEntriesAndSortsByModificationTime(t *testing.T) {
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	old := filepath.Join(root, "old.txt")
	newer := filepath.Join(root, "new.txt")
	if err := os.WriteFile(old, []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(newer, []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{".hidden", "__pycache__", "ignored.pyc"} {
		if name == "__pycache__" {
			if err := os.Mkdir(filepath.Join(root, name), 0o755); err != nil {
				t.Fatal(err)
			}
		} else if err := os.WriteFile(filepath.Join(root, name), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	base := time.Unix(100, 0)
	if err := os.Chtimes(old, base, base); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(newer, base.Add(time.Second), base.Add(time.Second)); err != nil {
		t.Fatal(err)
	}
	items, err := r.List(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 2 || items[0].Name != "old.txt" || items[1].Name != "new.txt" {
		t.Fatalf("items=%+v", items)
	}
	for _, item := range items {
		if item.Tags == nil {
			t.Fatalf("tags must be JSON [] not null: %+v", item)
		}
	}
}

func TestOpenRegularAllowsInRootSymlinkAndRejectsEscapingSymlinkAndFIFO(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink/fifo fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	inside := filepath.Join(root, "inside.txt")
	if err := os.WriteFile(inside, []byte("inside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("inside.txt", filepath.Join(root, "inside-link.txt")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, "inside-dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("inside-dir", filepath.Join(root, "inside-dir-link")); err != nil {
		t.Fatal(err)
	}
	items, listErr := r.List(context.Background(), session, ".")
	if listErr != nil {
		t.Fatal(listErr)
	}
	var linked *ListEntry
	for i := range items {
		if items[i].Name == "inside-link.txt" {
			linked = &items[i]
			break
		}
	}
	if linked == nil || linked.IsDir || linked.Path != "inside.txt" {
		t.Fatalf("in-root symlink listing=%+v, want canonical file path", linked)
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, "inside-link.txt")
	if err != nil {
		t.Fatalf("in-root symlink should be readable: %v", err)
	}
	content, readErr := io.ReadAll(f)
	_ = f.Close()
	if readErr != nil || string(content) != "inside" {
		t.Fatalf("in-root symlink content=%q err=%v", content, readErr)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "link.txt"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("symlink err=%v", err)
	}
	if items, err := r.List(context.Background(), session, "inside-dir-link/missing"); err != nil || len(items) != 0 {
		t.Fatalf("missing child below in-root symlink list=%v err=%v", items, err)
	}
	// A FIFO must never be opened for a request: opening it before checking its
	// mode would block the HTTP worker until another process writes to it.
	fifo := filepath.Join(root, "pipe")
	if err := mkfifo(fifo); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), session, "pipe"); !errors.Is(err, ErrNotRegular) {
		t.Fatalf("fifo err=%v", err)
	}
}

func TestListPreservesDanglingSymlinkAndValidSiblings(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	if err := os.WriteFile(filepath.Join(root, "sibling.txt"), []byte("sibling"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("missing.txt", filepath.Join(root, "dangling")); err != nil {
		t.Fatal(err)
	}

	items, err := r.List(context.Background(), session, ".")
	if err != nil {
		t.Fatalf("list with dangling symlink: %v", err)
	}
	byName := make(map[string]ListEntry, len(items))
	for _, item := range items {
		byName[item.Name] = item
	}
	if len(byName) != 2 {
		t.Fatalf("items=%+v, want dangling link and regular sibling", items)
	}
	dangling, ok := byName["dangling"]
	if !ok {
		t.Fatalf("items=%+v, missing dangling link", items)
	}
	if dangling.IsDir || dangling.Path != "dangling" || dangling.Tags == nil {
		t.Fatalf("dangling entry=%+v, want file-like lexical entry with [] tags", dangling)
	}
	if sibling, ok := byName["sibling.txt"]; !ok || sibling.IsDir {
		t.Fatalf("items=%+v, valid sibling missing or not a file", items)
	}
}

func TestUnixBackslashFilenameRoundTripsFromList(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("backslash is a path separator on Windows")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	name := "a\\b.txt"
	if err := os.WriteFile(filepath.Join(root, name), []byte("backslash"), 0o600); err != nil {
		t.Fatal(err)
	}
	items, err := r.List(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	var listed *ListEntry
	for i := range items {
		if items[i].Name == name {
			listed = &items[i]
			break
		}
	}
	if listed == nil || listed.Path != name {
		t.Fatalf("items=%+v, want literal backslash path", items)
	}
	f, _, _, err := r.OpenRegular(context.Background(), session, listed.Path)
	if err != nil {
		t.Fatalf("open listed backslash path: %v", err)
	}
	defer f.Close()
	content, err := io.ReadAll(f)
	if err != nil || string(content) != "backslash" {
		t.Fatalf("content=%q err=%v", content, err)
	}
}

func TestListRejectsSymlinkParentAndTreatsFileAsEmpty(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "linked-dir")); err != nil {
		t.Fatal(err)
	}
	if _, err := r.List(context.Background(), session, "linked-dir"); !errors.Is(err, ErrSymlink) {
		t.Fatalf("list symlink parent err=%v", err)
	}
	if err := os.WriteFile(filepath.Join(root, "plain.txt"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	items, err := r.List(context.Background(), session, "plain.txt")
	if err != nil {
		t.Fatal(err)
	}
	if len(items) != 0 {
		t.Fatalf("listing regular file=%v, want empty", items)
	}
}

func TestMissingWorkspaceAndMissingChildKeepNotFoundSemantics(t *testing.T) {
	root := t.TempDir()
	r := Resolver{Root: root}
	// A session directory can disappear during cleanup. It must not be
	// misclassified as an escaping symlink merely because an ancestor exists.
	if items, err := r.List(context.Background(), "gone", "."); err != nil || len(items) != 0 {
		t.Fatalf("missing workspace list=%v err=%v", items, err)
	}
	if _, _, _, err := r.OpenRegular(context.Background(), "gone", "missing.txt"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("missing workspace read err=%v, want not-exist", err)
	}

	_, session := testResolver(t)
	if items, err := r.List(context.Background(), session, "missing-dir"); err != nil || len(items) != 0 {
		t.Fatalf("missing child list=%v err=%v", items, err)
	}
}

func TestServeFileStreamsTextAndNativeRange(t *testing.T) {
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	textPath := filepath.Join(root, "note.txt")
	if err := os.WriteFile(textPath, []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodGet, "/", nil)
	recorder := httptest.NewRecorder()
	if err := r.ServeFile(context.Background(), session, "note.txt", recorder, req, false); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusOK || recorder.Body.String() != "hello" || recorder.Header().Get("Content-Type") != "text/plain; charset=utf-8" {
		t.Fatalf("code=%d headers=%v body=%q", recorder.Code, recorder.Header(), recorder.Body.String())
	}

	imagePath := filepath.Join(root, "image.png")
	if err := os.WriteFile(imagePath, []byte("0123456789"), 0o600); err != nil {
		t.Fatal(err)
	}
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("Range", "bytes=2-4")
	recorder = httptest.NewRecorder()
	if err := r.ServeFile(context.Background(), session, "image.png", recorder, req, false); err != nil {
		t.Fatal(err)
	}
	if recorder.Code != http.StatusPartialContent || recorder.Body.String() != "234" {
		t.Fatalf("native range code=%d body=%q headers=%v", recorder.Code, recorder.Body.String(), recorder.Header())
	}
}

func TestContentTypeIsDeterministicForCommonTextAndImageFormats(t *testing.T) {
	for name, want := range map[string]string{
		"README.md":  "text/markdown",
		"script.py":  "text/x-python",
		"photo.heic": "image/heic",
		"book.xlsx":  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		"deck.pptx":  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	} {
		if got := contentType(name); got != want {
			t.Errorf("contentType(%q)=%q, want %q", name, got, want)
		}
	}
}

func TestArchiveUsesRelativeEntriesAndSkipsDependencies(t *testing.T) {
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	if err := os.MkdirAll(filepath.Join(root, "docs", "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, "node_modules"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "docs", "a.txt"), []byte("a"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "docs", "nested", "b.txt"), []byte("b"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "node_modules", "bad.js"), []byte("bad"), 0o600); err != nil {
		t.Fatal(err)
	}
	archivePath, _, err := r.Archive(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	defer os.Remove(archivePath)
	archive, err := zip.OpenReader(archivePath)
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	if len(archive.File) != 2 || archive.File[0].Name != "docs/a.txt" || archive.File[1].Name != "docs/nested/b.txt" {
		names := make([]string, 0, len(archive.File))
		for _, file := range archive.File {
			names = append(names, file.Name)
		}
		t.Fatalf("names=%v", names)
	}
}

func TestArchiveRejectsSymlinkAndInvalidFileType(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.Archive(context.Background(), session, "."); !errors.Is(err, ErrSymlink) {
		t.Fatalf("archive symlink err=%v", err)
	}
}

func TestValidateUTF8RejectsMalformedBytes(t *testing.T) {
	file, err := os.CreateTemp(t.TempDir(), "utf8")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := file.Write([]byte{'o', 'k', 0xff}); err != nil {
		t.Fatal(err)
	}
	if err := file.Close(); err != nil {
		t.Fatal(err)
	}
	file, err = os.Open(file.Name())
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	if err := validateUTF8(file); !errors.Is(err, errInvalidUTF8) {
		t.Fatalf("err=%v", err)
	}
	_, _ = io.Copy(io.Discard, file)
}

func TestListWithHiddenIncludesDotEntriesButProtectsMetadata(t *testing.T) {
	r, session := testResolver(t)
	root, _ := r.Resolve(context.Background(), session, ".")
	for _, name := range []string{".git", ".blade", "src", "src/.config", "src/.blade"} {
		if err := os.MkdirAll(filepath.Join(root, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(root, ".env"), []byte("TEST=1"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		path  string
		show  bool
		names []string
	}{
		{".", false, []string{"src"}},
		{".", true, []string{".git", "src", ".env"}},
		{"src", false, []string{}},
		{"src", true, []string{".config", ".blade"}},
	} {
		items, err := r.ListForUserWithHidden(context.Background(), "", session, tc.path, tc.show)
		if err != nil {
			t.Fatal(err)
		}
		names := map[string]bool{}
		for _, item := range items {
			names[item.Name] = true
		}
		if len(items) != len(tc.names) {
			t.Fatalf("path=%s hidden=%v items=%+v", tc.path, tc.show, items)
		}
		for _, name := range tc.names {
			if !names[name] {
				t.Fatalf("missing %s in %+v", name, items)
			}
		}
	}
	if _, err := r.ListForUserWithHidden(context.Background(), "", session, ".blade", true); !errors.Is(err, ErrOutsideRoot) {
		t.Fatalf("metadata should remain protected: %v", err)
	}
}
