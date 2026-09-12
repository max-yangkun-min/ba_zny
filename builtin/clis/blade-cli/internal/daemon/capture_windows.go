//go:build windows

package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
)

type windowsCaptureRow struct {
	ID     int    `json:"id"`
	App    string `json:"app"`
	Title  string `json:"title"`
	X      int    `json:"x"`
	Y      int    `json:"y"`
	Width  int    `json:"width"`
	Height int    `json:"height"`
}

func listCaptureWindows() ([]captureWindow, error) {
	output, err := hideConsole(exec.Command("powershell.exe", "-NoProfile", "-EncodedCommand", encodePowerShell(windowsListScript))).Output()
	if err != nil {
		return nil, fmt.Errorf("列出 Windows 窗口失败: %w", err)
	}
	var rows []windowsCaptureRow
	if err := json.Unmarshal(output, &rows); err != nil {
		return nil, fmt.Errorf("解析 Windows 窗口列表失败: %w", err)
	}
	windows := make([]captureWindow, 0, len(rows))
	for _, row := range rows {
		if row.ID <= 0 || row.Width <= 0 || row.Height <= 0 {
			continue
		}
		windows = append(windows, captureWindow{
			ID:      row.ID,
			App:     row.App,
			Title:   row.Title,
			X:       row.X,
			Y:       row.Y,
			Width:   row.Width,
			Height:  row.Height,
			Visible: true,
		})
	}
	return windows, nil
}

func captureWindowPNG(ctx context.Context, windowID int) ([]byte, error) {
	dir, err := os.MkdirTemp("", "blade-capture-*")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	path := filepath.Join(dir, "frame.png")
	script := fmt.Sprintf(
		"$WindowId = %q; $OutPath = %q\n%s",
		strconv.Itoa(windowID),
		path,
		windowsCaptureScript,
	)
	cmd := hideConsole(exec.CommandContext(ctx, "powershell.exe", "-NoProfile", "-EncodedCommand", encodePowerShell(script)))
	if output, err := cmd.CombinedOutput(); err != nil {
		return nil, fmt.Errorf("捕获 Windows 窗口失败: %s", strings.TrimSpace(string(output)))
	}
	return os.ReadFile(path)
}

func encodePowerShell(script string) string {
	utf16 := make([]byte, 0, len(script)*2)
	for _, r := range script {
		if r > 0xffff {
			r = '?'
		}
		utf16 = append(utf16, byte(r), byte(r>>8))
	}
	return base64.StdEncoding.EncodeToString(utf16)
}

const windowsListScript = `
Add-Type @"
using System;
using System.Text;
using System.Runtime.InteropServices;
public class WinApi {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int count);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@
$rows = New-Object System.Collections.Generic.List[object]
[WinApi]::EnumWindows({
  param($hWnd, $lParam)
  if (-not [WinApi]::IsWindowVisible($hWnd)) { return $true }
  $sb = New-Object System.Text.StringBuilder 512
  [void][WinApi]::GetWindowText($hWnd, $sb, $sb.Capacity)
  $title = $sb.ToString()
  if ([string]::IsNullOrWhiteSpace($title)) { return $true }
  $rect = New-Object WinApi+RECT
  if (-not [WinApi]::GetWindowRect($hWnd, [ref]$rect)) { return $true }
  $w = $rect.Right - $rect.Left
  $h = $rect.Bottom - $rect.Top
  if ($w -le 0 -or $h -le 0) { return $true }
  [uint32]$pid = 0
  [void][WinApi]::GetWindowThreadProcessId($hWnd, [ref]$pid)
  $app = ""
  try { $app = (Get-Process -Id $pid -ErrorAction Stop).ProcessName } catch {}
  $rows.Add([pscustomobject]@{
    id = $hWnd.ToInt64(); app = $app; title = $title;
    x = $rect.Left; y = $rect.Top; width = $w; height = $h
  })
  return $true
}, [IntPtr]::Zero) | Out-Null
$rows | ConvertTo-Json -Compress
`

const windowsCaptureScript = `
Add-Type -AssemblyName System.Drawing
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WinApi {
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
  public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
"@
$hwnd = [IntPtr]::new([Int64]::Parse($WindowId))
$rect = New-Object WinApi+RECT
if (-not [WinApi]::GetWindowRect($hwnd, [ref]$rect)) { throw "GetWindowRect failed" }
$width = $rect.Right - $rect.Left
$height = $rect.Bottom - $rect.Top
if ($width -le 0 -or $height -le 0) { throw "invalid window size" }
$bmp = New-Object System.Drawing.Bitmap $width, $height
$gfx = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $gfx.GetHdc()
try {
  [void][WinApi]::PrintWindow($hwnd, $hdc, 2)
} finally {
  $gfx.ReleaseHdc($hdc)
  $gfx.Dispose()
}
$bmp.Save($OutPath, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
`
