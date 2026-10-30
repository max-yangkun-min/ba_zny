import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export function browserExtensionsScript(browser: "chrome" | "edge", executable: string): string {
  const url = browser === "edge" ? "edge://extensions/" : "chrome://extensions/"
  const literal = (value: string) => `'${value.replace(/'/g, "''")}'`
  // Chromium filters internal URLs supplied on the command line. Navigate the
  // address bar of a newly created window, never an existing user tab. Match the
  // executable and window handle before using UI Automation or sending Enter.
  return `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Windows.Forms
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class ExtensionBrowserWindow {
  public delegate bool Callback(IntPtr hwnd, IntPtr state);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr state);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  public static IntPtr[] All() {
    var windows = new List<IntPtr>();
    EnumWindows((hwnd, state) => { windows.Add(hwnd); return true; }, IntPtr.Zero);
    return windows.ToArray();
  }
}
'@
$executable = ${literal(executable)}
$url = ${literal(url)}
$before = @([ExtensionBrowserWindow]::All() | ForEach-Object { $_.ToInt64() })
$start = New-Object Diagnostics.ProcessStartInfo
$start.FileName = $executable
$start.Arguments = '--new-window about:blank'
$start.UseShellExecute = $false
$launched = [Diagnostics.Process]::Start($start)
$target = [IntPtr]::Zero
$deadline = [DateTime]::UtcNow.AddSeconds(10)
while ($target -eq [IntPtr]::Zero -and [DateTime]::UtcNow -lt $deadline) {
  foreach ($handle in [ExtensionBrowserWindow]::All()) {
    if ($before -contains $handle.ToInt64() -or ![ExtensionBrowserWindow]::IsWindowVisible($handle)) { continue }
    $ownerId = [uint32]0
    [void][ExtensionBrowserWindow]::GetWindowThreadProcessId($handle, [ref]$ownerId)
    $owner = Get-Process -Id $ownerId -ErrorAction SilentlyContinue
    if ($owner.Path -eq $executable) { $target = $handle; break }
  }
  if ($target -eq [IntPtr]::Zero) { Start-Sleep -Milliseconds 100 }
}
if ($target -eq [IntPtr]::Zero) { throw 'Could not identify the new browser window' }
$window = [Windows.Automation.AutomationElement]::FromHandle($target)
$condition = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ClassNameProperty, 'OmniboxViewViews')
$address = $null
while (!$address -and [DateTime]::UtcNow -lt $deadline) {
  $address = $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
  if (!$address) { Start-Sleep -Milliseconds 100 }
}
if (!$address) { throw 'Could not find the browser address bar' }
[void][ExtensionBrowserWindow]::SetForegroundWindow($target)
$address.SetFocus()
$value = $address.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern)
$focusDeadline = [DateTime]::UtcNow.AddMilliseconds(800)
do {
  $focused = [Windows.Automation.AutomationElement]::FocusedElement
  if ([ExtensionBrowserWindow]::GetForegroundWindow() -eq $target -and $focused.Current.ClassName -eq 'OmniboxViewViews' -and $focused.Current.ProcessId -eq $window.Current.ProcessId) { break }
  Start-Sleep -Milliseconds 50
} while ([DateTime]::UtcNow -lt $focusDeadline)
if ([ExtensionBrowserWindow]::GetForegroundWindow() -ne $target -or $focused.Current.ClassName -ne 'OmniboxViewViews' -or $focused.Current.ProcessId -ne $window.Current.ProcessId) {
  throw 'Browser focus changed; navigation cancelled'
}
$value.SetValue($url)
if ([ExtensionBrowserWindow]::GetForegroundWindow() -ne $target -or ![Windows.Automation.Automation]::Compare([Windows.Automation.AutomationElement]::FocusedElement, $address)) { throw 'Address bar focus changed; navigation cancelled' }
[Windows.Forms.SendKeys]::SendWait('{ENTER}')
Start-Sleep -Milliseconds 500
$current = $value.Current.Value
if ($current.TrimEnd('/') -ne $url.TrimEnd('/')) { throw 'Browser did not navigate to the extensions page' }
`
}

export async function openBrowserExtensions(browser: "chrome" | "edge", executable: string): Promise<void> {
  const url = browser === "edge" ? "edge://extensions/" : "chrome://extensions/"
  const script = browserExtensionsScript(browser, executable)
  try {
    await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      windowsHide: true, timeout: 20000,
    })
  } catch (cause) {
    throw new Error(`无法自动打开扩展管理页，请在所选浏览器地址栏输入 ${url}`, { cause })
  }
}
