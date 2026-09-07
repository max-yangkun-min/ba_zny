package workspace

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestWorkspaceMutationsBasic(t *testing.T) {
	r, session := testResolver(t)
	ctx := context.Background()
	if err := r.WriteFile(ctx, "user-a", session, "dir/a.txt", []byte("hello")); err != nil {
		t.Fatal(err)
	}
	root, err := r.Resolve(ctx, session, ".")
	if err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(filepath.Join(root, "dir", "a.txt")); err != nil || string(got) != "hello" {
		t.Fatalf("written content=%q err=%v", got, err)
	}
	renamePath, err := r.Rename(ctx, "user-a", session, "dir/a.txt", "b.txt")
	if err != nil || renamePath != "dir/b.txt" {
		t.Fatalf("rename path=%q err=%v", renamePath, err)
	}
	copyPath, err := r.Copy(ctx, "user-a", session, "dir/b.txt")
	if err != nil || copyPath != "dir/b_copy.txt" {
		t.Fatalf("copy path=%q err=%v", copyPath, err)
	}
	sharePath, targetPath, err := r.Share(ctx, "user-a", session, "dir/b.txt", "shared.txt", "exports")
	if err != nil || sharePath != ".share/exports/shared.txt" || targetPath != "dir/b.txt" {
		t.Fatalf("share path=%q target=%q err=%v", sharePath, targetPath, err)
	}
	if got, err := os.ReadFile(filepath.Join(root, ".share", "exports", "shared.txt")); err != nil || string(got) != "hello" {
		t.Fatalf("shared content=%q err=%v", got, err)
	}
	if err := r.Delete(ctx, "user-a", session, "dir/b.txt"); err != nil {
		t.Fatal(err)
	}
}

func TestMutationResponsesNormalizeTrailingSlash(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "foo"), []byte("copy"), 0o600); err != nil {
		t.Fatal(err)
	}
	copyPath, err := r.Copy(context.Background(), "user-a", session, "foo/")
	if err != nil || copyPath != "foo_copy" {
		t.Fatalf("copy trailing-slash path=%q err=%v, want foo_copy", copyPath, err)
	}

	if err := os.Mkdir(filepath.Join(root, "dir"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "dir", "foo"), []byte("rename"), 0o600); err != nil {
		t.Fatal(err)
	}
	renamePath, err := r.Rename(context.Background(), "user-a", session, "dir/foo/", "bar")
	if err != nil || renamePath != "dir/bar" {
		t.Fatalf("rename trailing-slash path=%q err=%v, want dir/bar", renamePath, err)
	}
}

func TestSuccessfulMutationsReclaimStagingRoots(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if err := r.WriteFile(ctx, "user-a", session, "write.txt", []byte("write")); err != nil {
		t.Fatal(err)
	}
	assertNoMutationStagingRoots(t, root)
	if err := r.CreateFileReader(ctx, "user-a", session, "upload.txt", strings.NewReader("upload")); err != nil {
		t.Fatal(err)
	}
	assertNoMutationStagingRoots(t, root)
	if _, err := r.Copy(ctx, "user-a", session, "upload.txt"); err != nil {
		t.Fatal(err)
	}
	assertNoMutationStagingRoots(t, root)
	if _, _, err := r.Share(ctx, "user-a", session, "upload.txt", "shared.txt", "exports"); err != nil {
		t.Fatal(err)
	}
	assertNoMutationStagingRoots(t, root)
}

func assertNoMutationStagingRoots(t *testing.T, root string) {
	t.Helper()
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path != root && strings.HasPrefix(entry.Name(), ".blade-") {
			t.Fatalf("staging root remains after successful mutation: %s", path)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestCopyPreservesObservableFileMetadata(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "source.txt")
	if err := os.WriteFile(source, []byte("metadata"), 0o640); err != nil {
		t.Fatal(err)
	}
	wantedTime := time.Unix(1_700_000_000, 123_000_000)
	if err := os.Chtimes(source, wantedTime, wantedTime); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(source)
	if err != nil {
		t.Fatal(err)
	}
	if err := setTagsOnFile(file, []string{"用户上传"}); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	sourceTags := readTagsFromFile(file)
	_ = file.Close()

	copyPath, err := r.Copy(context.Background(), "user-a", session, "source.txt")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, filepath.FromSlash(copyPath))
	sourceInfo, err := os.Stat(source)
	if err != nil {
		t.Fatal(err)
	}
	targetInfo, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if delta := targetInfo.ModTime().Sub(sourceInfo.ModTime()); delta > time.Millisecond || delta < -time.Millisecond {
		t.Fatalf("copy mtime=%s, source mtime=%s", targetInfo.ModTime(), sourceInfo.ModTime())
	}
	if targetTags := readTags(root, target); len(sourceTags) != 0 && !slices.Equal(targetTags, sourceTags) {
		t.Fatalf("copy tags=%v, source tags=%v", targetTags, sourceTags)
	}
}

func TestWritePreservesUploadTagsWhenReplacingFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("xattr fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "uploaded.txt")
	if err := os.WriteFile(path, []byte("old"), 0o640); err != nil {
		t.Fatal(err)
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := setTagsOnFile(file, []string{"用户上传"}); err != nil {
		_ = file.Close()
		t.Fatal(err)
	}
	wanted := readTagsFromFile(file)
	_ = file.Close()
	if err := r.WriteFile(context.Background(), "user-a", session, "uploaded.txt", []byte("new")); err != nil {
		t.Fatal(err)
	}
	if got, err := os.ReadFile(path); err != nil || string(got) != "new" {
		t.Fatalf("replaced content=%q err=%v", got, err)
	}
	if len(wanted) != 0 && !slices.Equal(readTags(root, path), wanted) {
		t.Fatalf("replacement tags=%v, want %v", readTags(root, path), wanted)
	}
}

func TestMutationFollowsTrustedWorkspaceRootSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "s-root-link"
	shared := filepath.Join(root, "shared", "workspace")
	if err := os.MkdirAll(shared, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(root, session), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(shared, filepath.Join(root, session, "workspace")); err != nil {
		t.Fatal(err)
	}
	pinned, err := OpenTrustedRoot(filepath.Join(root, session, "workspace"))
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
	if err := r.WriteFile(context.Background(), "user-a", session, "nested/file.txt", []byte("ok")); err != nil {
		t.Fatalf("write through trusted root symlink: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(shared, "nested", "file.txt")); err != nil || string(got) != "ok" {
		t.Fatalf("content=%q err=%v", got, err)
	}
}

func TestMutationUsesPinnedRootAfterWorkspacePathReplacement(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("descriptor replacement fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "s-pinned-write"
	original := filepath.Join(root, "original-workspace")
	replacement := filepath.Join(root, "replacement-workspace")
	if err := os.MkdirAll(original, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(replacement, 0o755); err != nil {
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
	if err := os.Rename(original, original+".old"); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(original, 0o755); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	if err := r.WriteFile(context.Background(), "user-a", session, "nested/file.txt", []byte("pinned")); err != nil {
		t.Fatalf("write through pinned root: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(original+".old", "nested", "file.txt")); err != nil || string(got) != "pinned" {
		t.Fatalf("pinned content=%q err=%v", got, err)
	}
	if _, err := os.Stat(filepath.Join(original, "nested", "file.txt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("write followed replaced workspace path: err=%v", err)
	}
}

func TestMutationRejectsRootCreatedAfterMissingPin(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("missing-root pin fixture is Unix-specific")
	}
	root := t.TempDir()
	session := "s-missing-pinned-root"
	workspacePath := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Dir(workspacePath), 0o755); err != nil {
		t.Fatal(err)
	}
	pinned, err := pinUntrustedRoot(workspacePath)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	if pinned.file != nil {
		t.Fatal("fixture root unexpectedly existed when pinned")
	}
	// The pathname becomes populated after the resolver snapshot. A mutation
	// must still use the snapshot and fail closed rather than opening this new
	// object (or a symlink installed at the same name).
	if err := os.Mkdir(workspacePath, 0o755); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	err = r.WriteFile(context.Background(), "user-a", session, "new.txt", []byte("must-not-write"))
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("write after missing-root pin err=%v, want fs.ErrNotExist", err)
	}
	if _, statErr := os.Stat(filepath.Join(workspacePath, "new.txt")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("mutation recreated missing pinned root: stat err=%v", statErr)
	}
}

func TestEnsureDirectoryRejectsRootCreatedAfterMissingPin(t *testing.T) {
	root := t.TempDir()
	session := "s-missing-pinned-directory"
	workspacePath := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Dir(workspacePath), 0o755); err != nil {
		t.Fatal(err)
	}
	pinned, err := pinUntrustedRoot(workspacePath)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	if pinned.file != nil {
		t.Fatal("fixture root unexpectedly existed when pinned")
	}
	// Populate the pathname only after the resolver snapshot. EnsureDirectory
	// must use that snapshot and fail closed instead of creating a new root.
	if err := os.Mkdir(workspacePath, 0o755); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
	}
	err = r.EnsureDirectory(context.Background(), "user-a", session, "uploads")
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("ensure directory after missing-root pin err=%v, want fs.ErrNotExist", err)
	}
	if _, statErr := os.Stat(filepath.Join(workspacePath, "uploads")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("EnsureDirectory recreated missing pinned root: stat err=%v", statErr)
	}
}

func TestSessionLocalRootFallbackMaterializesForMutation(t *testing.T) {
	root := t.TempDir()
	session := "s-missing-local-root"
	workspacePath := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(workspacePath, 0o755); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root:          root,
		AllowUserHome: func(context.Context) bool { return false },
	}
	if err := r.WriteFile(context.Background(), "viewer", session, "/root/created.txt", []byte("fallback")); err != nil {
		t.Fatalf("write through missing session-local root: %v", err)
	}
	content, err := os.ReadFile(filepath.Join(workspacePath, ".root", "created.txt"))
	if err != nil {
		t.Fatalf("read materialized fallback file: %v", err)
	}
	if string(content) != "fallback" {
		t.Fatalf("fallback content=%q, want fallback", content)
	}
}

func TestShareRejectsMissingPinnedSessionRootWithUserHomeSource(t *testing.T) {
	root := t.TempDir()
	session := "s-missing-share-root"
	workspacePath := filepath.Join(root, session, "workspace")
	if err := os.MkdirAll(filepath.Dir(workspacePath), 0o755); err != nil {
		t.Fatal(err)
	}
	pinned, err := pinUntrustedRoot(workspacePath)
	if err != nil {
		t.Fatal(err)
	}
	defer pinned.Close()
	if pinned.file != nil {
		t.Fatal("fixture root unexpectedly existed when pinned")
	}
	home := filepath.Join(root, "user-home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(home, "source.txt"), []byte("source"), 0o600); err != nil {
		t.Fatal(err)
	}
	r := Resolver{
		Root: root,
		TrustedSessionWorkspace: func(context.Context, string) (*PinnedRoot, error) {
			return pinned, nil
		},
		UserHome: func(context.Context, string, string) (string, error) {
			return home, nil
		},
	}
	_, _, err = r.Share(context.Background(), "user-a", session, "/root/source.txt", "shared.txt", "")
	if !errors.Is(err, fs.ErrNotExist) {
		t.Fatalf("share with missing pinned session root err=%v, want fs.ErrNotExist", err)
	}
	if _, statErr := os.Stat(workspacePath); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("share recreated missing session root: stat err=%v", statErr)
	}
}

func TestWriteRejectsMetadataAndRoots(t *testing.T) {
	r, session := testResolver(t)
	ctx := context.Background()
	if err := r.WriteFile(ctx, "user-a", session, ".blade/x", []byte("x")); !errors.Is(err, ErrOutsideRoot) {
		t.Fatalf("metadata write err=%v", err)
	}
	for _, raw := range []string{".", ""} {
		if err := r.Delete(ctx, "user-a", session, raw); !errors.Is(err, ErrRootOperation) {
			t.Errorf("Delete(%q) err=%v, want ErrRootOperation", raw, err)
		}
	}
	if _, err := r.Rename(ctx, "user-a", session, ".", "new"); !errors.Is(err, ErrRootOperation) {
		t.Fatalf("Rename root err=%v", err)
	}
}

func TestMutationsUseResolvedUserHomeRoot(t *testing.T) {
	r, session := testResolver(t)
	home := filepath.Join(t.TempDir(), "user-home")
	if err := os.MkdirAll(home, 0o755); err != nil {
		t.Fatal(err)
	}
	r.UserHome = func(context.Context, string, string) (string, error) { return home, nil }
	ctx := context.Background()
	if err := r.WriteFile(ctx, "user-a", session, "/root/notes/a.txt", []byte("home")); err != nil {
		t.Fatalf("write user-home file: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(home, "notes", "a.txt")); err != nil || string(got) != "home" {
		t.Fatalf("user-home content=%q err=%v", got, err)
	}
	if _, err := r.Rename(ctx, "user-a", session, "/root/notes/a.txt", "b.txt"); err != nil {
		t.Fatalf("rename user-home file: %v", err)
	}
	if _, err := r.Copy(ctx, "user-a", session, "/root/notes/b.txt"); err != nil {
		t.Fatalf("copy user-home file: %v", err)
	}
	if err := r.Delete(ctx, "user-a", session, "/root/notes/b_copy.txt"); err != nil {
		t.Fatalf("delete user-home copy: %v", err)
	}
	if _, err := os.Stat(filepath.Join(r.Root, session, "workspace", "notes")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("mutation unexpectedly used session workspace: err=%v", err)
	}
	for _, raw := range []string{"/root", "/root/文档"} {
		if err := r.Delete(ctx, "user-a", session, raw); !errors.Is(err, ErrRootOperation) && !errors.Is(err, ErrOutsideRoot) {
			t.Errorf("Delete(%q) err=%v, want protected-root error", raw, err)
		}
	}
}

func TestShareRejectsSourceSymlinkAncestor(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	r, session := testResolver(t)
	workspaceRoot, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.WriteFile(filepath.Join(outside, "secret.txt"), []byte("secret"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspaceRoot, "out")); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.Share(context.Background(), "user-a", session, "out/secret.txt", "copy.txt", ""); !errors.Is(err, ErrSymlink) {
		t.Fatalf("share through source symlink err=%v, want ErrSymlink", err)
	}
}

func TestSharePreservesUnixBackslashSourceName(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("backslash is a path separator on Windows")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	name := "a\\b.txt"
	if err := os.WriteFile(filepath.Join(root, name), []byte("literal"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, target, err := r.Share(context.Background(), "user-a", session, name, "copy.txt", "")
	if err != nil {
		t.Fatalf("share literal backslash path: %v", err)
	}
	if target != name || path != ".share/copy.txt" {
		t.Fatalf("path=%q target=%q", path, target)
	}
	if got, err := os.ReadFile(filepath.Join(root, ".share", "copy.txt")); err != nil || string(got) != "literal" {
		t.Fatalf("shared content=%q err=%v", got, err)
	}
}

func TestShareNormalizesLinkNameInResponse(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "report.pdf"), []byte("report"), 0o600); err != nil {
		t.Fatal(err)
	}
	path, target, err := r.Share(context.Background(), "user-a", session, "report.pdf", "  shared.pdf  ", "  exports  ")
	if err != nil {
		t.Fatal(err)
	}
	if path != ".share/exports/shared.pdf" || target != "report.pdf" {
		t.Fatalf("path=%q target=%q", path, target)
	}
	if _, err := os.Stat(filepath.Join(root, ".share", "exports", "shared.pdf")); err != nil {
		t.Fatalf("normalized target missing: %v", err)
	}
}

func TestShareFailurePreservesExistingTarget(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("special-file fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(root, ".share"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".share", "published.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := mkfifo(filepath.Join(root, "pipe")); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	if _, _, err := r.Share(context.Background(), "user-a", session, "pipe", "published.txt", ""); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("share special source err=%v, want ErrUnsupported", err)
	}
	if got, err := os.ReadFile(filepath.Join(root, ".share", "published.txt")); err != nil || string(got) != "old" {
		t.Fatalf("existing share content=%q err=%v", got, err)
	}
}

func TestShareReplacesExistingNonEmptyDirectory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("descriptor-relative directory exchange is Unix-specific")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "source")
	if err := os.MkdirAll(filepath.Join(source, "nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "nested", "new.txt"), []byte("new"), 0o600); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, ".share", "published")
	if err := os.MkdirAll(filepath.Join(target, "old-nested"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(target, "old-nested", "old.txt"), []byte("old"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := r.Share(context.Background(), "user-a", session, "source", "published", ""); err != nil {
		t.Fatalf("replace non-empty share: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(target, "nested", "new.txt")); err != nil || string(got) != "new" {
		t.Fatalf("new shared content=%q err=%v", got, err)
	}
	if _, err := os.Stat(filepath.Join(target, "old-nested")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("old shared content remains: err=%v", err)
	}
	assertNoMutationStagingRoots(t, root)
}

func TestMutationSyncResourceIndexAfterSuccessfulOperations(t *testing.T) {
	r, session := testResolver(t)
	var calls []string
	r.SyncResourceIndex = func(_ context.Context, root string, paths []string) {
		calls = append(calls, fmt.Sprintf("%s:%v", root, paths))
	}
	ctx := context.Background()
	if err := r.WriteFile(ctx, "user-a", session, "resource/a.txt", []byte("a")); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Rename(ctx, "user-a", session, "resource/a.txt", "b.txt"); err != nil {
		t.Fatal(err)
	}
	if _, err := r.Copy(ctx, "user-a", session, "resource/b.txt"); err != nil {
		t.Fatal(err)
	}
	if err := r.Delete(ctx, "user-a", session, "resource/b_copy.txt"); err != nil {
		t.Fatal(err)
	}
	if len(calls) != 4 {
		t.Fatalf("sync calls=%d (%v), want one per successful mutation", len(calls), calls)
	}
}

func TestCreateFileReaderDoesNotOverwriteExistingTarget(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(root, "existing.txt")
	if err := os.WriteFile(target, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	err = r.CreateFileReader(context.Background(), "user-a", session, "existing.txt", strings.NewReader("replacement"))
	if !errors.Is(err, os.ErrExist) {
		t.Fatalf("err=%v, want os.ErrExist", err)
	}
	if got, readErr := os.ReadFile(target); readErr != nil || string(got) != "original" {
		t.Fatalf("target content=%q err=%v", got, readErr)
	}
}

func TestCreateFileReaderRejectsFinalSymlink(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("outside"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(root, "target.txt")); err != nil {
		t.Fatal(err)
	}
	err = r.CreateFileReader(context.Background(), "user-a", session, "target.txt", strings.NewReader("new"))
	if !errors.Is(err, ErrSymlink) {
		t.Fatalf("symlink create err=%v, want ErrSymlink", err)
	}
	if got, _ := os.ReadFile(outside); string(got) != "outside" {
		t.Fatalf("outside target changed: %q", got)
	}
}

func TestCopyRejectsNestedSpecialFile(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("special-file fixture is Unix-specific")
	}
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	tree := filepath.Join(root, "tree")
	if err := os.Mkdir(tree, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := mkfifo(filepath.Join(tree, "pipe")); err != nil {
		t.Skipf("mkfifo unavailable: %v", err)
	}
	if _, err := r.Copy(context.Background(), "user-a", session, "tree"); !errors.Is(err, ErrUnsupported) {
		t.Fatalf("copy nested fifo err=%v, want ErrUnsupported", err)
	}
	if _, err := os.Stat(filepath.Join(root, "tree_copy")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed copy left destination behind: err=%v", err)
	}
}
