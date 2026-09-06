//go:build linux || darwin || freebsd || netbsd

package workspace

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

func TestCreateMutationFileHonorsProcessUmask(t *testing.T) {
	parentPath := t.TempDir()
	parent, err := os.Open(parentPath)
	if err != nil {
		t.Fatal(err)
	}
	defer parent.Close()

	previous := unix.Umask(0o077)
	t.Cleanup(func() { unix.Umask(previous) })
	if err := createMutationFile(parent, "new.txt", strings.NewReader("new")); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(parentPath + "/new.txt")
	if err != nil {
		t.Fatal(err)
	}
	if got := info.Mode().Perm(); got != 0o600 {
		t.Fatalf("new file mode=%#o, want %#o after umask", got, 0o600)
	}
}

func TestMutationParentDirectoriesHonorProcessUmask(t *testing.T) {
	root := t.TempDir()
	previous := unix.Umask(0o002)
	t.Cleanup(func() { unix.Umask(previous) })

	if err := secureWriteFile(root, filepath.Join(root, "nested", "file.txt"), strings.NewReader("content")); err != nil {
		t.Fatal(err)
	}
	directoryInfo, err := os.Stat(filepath.Join(root, "nested"))
	if err != nil {
		t.Fatal(err)
	}
	if got := directoryInfo.Mode().Perm(); got != 0o775 {
		t.Fatalf("created parent mode=%#o, want %#o after umask", got, 0o775)
	}
	fileInfo, err := os.Stat(filepath.Join(root, "nested", "file.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if got := fileInfo.Mode().Perm(); got != 0o664 {
		t.Fatalf("created file mode=%#o, want %#o after umask", got, 0o664)
	}
}

func TestCopyDirectoryKeepsNormalWritableDestinationMode(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	source := filepath.Join(root, "read-only")
	if err := os.Mkdir(source, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "child.txt"), []byte("child"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(source, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(source, 0o755) })

	copyPath, err := r.Copy(context.Background(), "user-a", session, "read-only")
	if err != nil {
		t.Fatal(err)
	}
	copied, err := os.Stat(filepath.Join(root, filepath.FromSlash(copyPath)))
	if err != nil {
		t.Fatal(err)
	}
	if copied.Mode().Perm()&0o200 == 0 {
		t.Fatalf("copied directory mode=%#o, want owner-writable normal copy", copied.Mode().Perm())
	}
}
