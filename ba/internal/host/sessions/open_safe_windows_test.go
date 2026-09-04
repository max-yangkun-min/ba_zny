//go:build windows

package sessions

import "testing"

func TestNormalizeWindowsHandlePath(t *testing.T) {
	for input, want := range map[string]string{
		`\\?\unc\server\share\history`: `\\server\share\history`,
		`\\?\UNC\server\share\history`: `\\server\share\history`,
		`\\?\C:\history`:               `C:\history`,
	} {
		if got := normalizeWindowsHandlePath(input); got != want {
			t.Errorf("%q -> %q, want %q", input, got, want)
		}
	}
}
