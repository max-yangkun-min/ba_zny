//go:build windows

package daemon

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
)

func TestRefreshWindowsShellPathPreservesUnicode(t *testing.T) {
	// Match the Electron-managed daemon: no inherited UTF-8 developer console.
	const helper = "BLADE_TEST_UNICODE_PATH_HELPER"
	if os.Getenv(helper) != "1" {
		cmd := exec.Command(os.Args[0], "-test.run=^TestRefreshWindowsShellPathPreservesUnicode$", "-test.v")
		cmd.Env = append(os.Environ(), helper+"=1")
		cmd.SysProcAttr = &syscall.SysProcAttr{CreationFlags: 0x08000000, HideWindow: true} // CREATE_NO_WINDOW
		if output, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("console-less daemon PATH refresh: %v\n%s", err, output)
		}
		return
	}
	if _, err := exec.LookPath("powershell.exe"); err != nil {
		t.Skip("Windows PowerShell is required")
	}
	home := t.TempDir()
	bin := filepath.Join(home, "桌面 tools")
	if err := os.Mkdir(bin, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	if err := refreshWindowsShellPath(home); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(os.Getenv("PATH"), bin) {
		t.Fatalf("PowerShell lost the Unicode tool directory %q (first PATH entry: %q)", bin, strings.Split(os.Getenv("PATH"), string(os.PathListSeparator))[0])
	}
}
