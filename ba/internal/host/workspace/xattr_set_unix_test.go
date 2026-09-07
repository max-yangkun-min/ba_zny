//go:build linux || darwin || freebsd || netbsd

package workspace

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"

	"golang.org/x/sys/unix"
)

func TestUnixModeFromFileModePreservesSpecialBits(t *testing.T) {
	tests := []struct {
		name string
		mode os.FileMode
		want uint32
	}{
		{name: "ordinary", mode: 0o640, want: 0o640},
		{name: "setuid", mode: 0o751 | os.ModeSetuid, want: 0o4751},
		{name: "setgid", mode: 0o640 | os.ModeSetgid, want: 0o2640},
		{name: "sticky", mode: 0o755 | os.ModeSticky, want: 0o1755},
		{name: "all special", mode: 0o751 | os.ModeSetuid | os.ModeSetgid | os.ModeSticky, want: 0o7751},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			if got := unixModeFromFileMode(test.mode); got != test.want {
				t.Fatalf("unixModeFromFileMode(%#o) = %#o, want %#o", test.mode, got, test.want)
			}
		})
	}
}

func TestCopyFileMetadataPreservesAccessAndModifyTimes(t *testing.T) {
	dir := t.TempDir()
	sourcePath := dir + "/source"
	destinationPath := dir + "/destination"
	if err := os.WriteFile(sourcePath, []byte("source"), 0o640); err != nil {
		t.Fatal(err)
	}
	source, err := os.Open(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	destination, err := os.OpenFile(destinationPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer destination.Close()

	access := time.Unix(1_700_000_100, 123_456_000)
	modified := time.Unix(1_700_000_000, 654_321_000)
	wantAccess := unix.TimevalToNsec(unix.NsecToTimeval(access.UnixNano()))
	wantModified := unix.TimevalToNsec(unix.NsecToTimeval(modified.UnixNano()))
	if err := unix.Futimes(int(source.Fd()), []unix.Timeval{
		unix.NsecToTimeval(access.UnixNano()),
		unix.NsecToTimeval(modified.UnixNano()),
	}); err != nil {
		t.Fatal(err)
	}
	if err := copyFileMetadata(source, destination); err != nil {
		t.Fatal(err)
	}
	var copied unix.Stat_t
	if err := unix.Fstat(int(destination.Fd()), &copied); err != nil {
		t.Fatal(err)
	}
	gotAccess := unix.TimespecToNsec(copied.Atim)
	gotModified := unix.TimespecToNsec(copied.Mtim)
	accessDelta := gotAccess - wantAccess
	modifiedDelta := gotModified - wantModified
	if accessDelta > 1_000 || accessDelta < -1_000 || modifiedDelta > 1_000 || modifiedDelta < -1_000 {
		t.Fatalf("copied times atime=%d mtime=%d, want atime=%d mtime=%d", gotAccess, gotModified, wantAccess, wantModified)
	}
}

func TestCopyFileMetadataCopiesAllXattrsBeforeReadOnlyMode(t *testing.T) {
	dir := t.TempDir()
	sourcePath := dir + "/source"
	destinationPath := dir + "/destination"
	if err := os.WriteFile(sourcePath, []byte("source"), 0o640); err != nil {
		t.Fatal(err)
	}
	source, err := os.OpenFile(sourcePath, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer source.Close()
	if err := os.Chmod(sourcePath, 0o400); err != nil {
		t.Fatal(err)
	}
	destination, err := os.OpenFile(destinationPath, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer destination.Close()

	name := "user.blade_agent.copy_test"
	if runtime.GOOS == "darwin" {
		name = "com.blade-agent.copy-test"
	}
	want := []byte("opaque metadata")
	if err := unix.Fsetxattr(int(source.Fd()), name, want, 0); err != nil {
		if isOptionalXattrError(err) || err == unix.ENOTSUP || err == unix.EINVAL {
			t.Skipf("extended attributes unavailable: %v", err)
		}
		t.Fatal(err)
	}
	if err := copyFileMetadata(source, destination); err != nil {
		t.Fatal(err)
	}
	got, ok := getXattr(destination, name)
	if !ok {
		t.Fatalf("copied xattr %q missing", name)
	}
	if string(got) != string(want) {
		t.Fatalf("copied xattr = %q, want %q", got, want)
	}
	info, err := destination.Stat()
	if err != nil {
		t.Fatal(err)
	}
	if got, wantMode := info.Mode().Perm(), os.FileMode(0o400); got != wantMode {
		t.Fatalf("copied mode = %o, want %o", got, wantMode)
	}
}

func TestReadOnlyXattrFileCopyAndReplacementPreserveMetadata(t *testing.T) {
	r, session := testResolver(t)
	root, err := r.Resolve(context.Background(), session, ".")
	if err != nil {
		t.Fatal(err)
	}
	sourcePath := filepath.Join(root, "readonly-source.txt")
	if err := os.WriteFile(sourcePath, []byte("original"), 0o600); err != nil {
		t.Fatal(err)
	}
	source, err := os.OpenFile(sourcePath, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	xattrName := "user.blade_agent.integration"
	if runtime.GOOS == "darwin" {
		xattrName = "com.blade-agent.integration"
	}
	want := []byte("opaque integration metadata")
	if err := unix.Fsetxattr(int(source.Fd()), xattrName, want, 0); err != nil {
		_ = source.Close()
		if isOptionalXattrError(err) || err == unix.ENOTSUP || err == unix.EINVAL {
			t.Skipf("extended attributes unavailable: %v", err)
		}
		t.Fatal(err)
	}
	if err := unix.Fchmod(int(source.Fd()), 0o444); err != nil {
		_ = source.Close()
		t.Fatal(err)
	}
	if err := source.Close(); err != nil {
		t.Fatal(err)
	}

	copyPath, err := r.Copy(context.Background(), "user-a", session, "readonly-source.txt")
	if err != nil {
		t.Fatalf("copy read-only xattr source: %v", err)
	}
	copyFile, err := os.Open(filepath.Join(root, filepath.FromSlash(copyPath)))
	if err != nil {
		t.Fatal(err)
	}
	gotCopyXattr, ok := getXattr(copyFile, xattrName)
	copyInfo, statErr := copyFile.Stat()
	_ = copyFile.Close()
	if !ok || string(gotCopyXattr) != string(want) {
		t.Fatalf("copied xattr=%q present=%v, want %q", gotCopyXattr, ok, want)
	}
	if statErr != nil {
		t.Fatal(statErr)
	}
	if got := copyInfo.Mode().Perm(); got != 0o444 {
		t.Fatalf("copied mode=%#o, want %#o", got, 0o444)
	}

	if err := r.WriteFile(context.Background(), "user-a", session, "readonly-source.txt", []byte("replacement")); err != nil {
		t.Fatalf("replace read-only xattr source: %v", err)
	}
	replaced, err := os.Open(sourcePath)
	if err != nil {
		t.Fatal(err)
	}
	gotReplacementXattr, ok := getXattr(replaced, xattrName)
	replacedInfo, statErr := replaced.Stat()
	_ = replaced.Close()
	if !ok || string(gotReplacementXattr) != string(want) {
		t.Fatalf("replacement xattr=%q present=%v, want %q", gotReplacementXattr, ok, want)
	}
	if statErr != nil {
		t.Fatal(statErr)
	}
	if got := replacedInfo.Mode().Perm(); got != 0o444 {
		t.Fatalf("replacement mode=%#o, want %#o", got, 0o444)
	}
}
