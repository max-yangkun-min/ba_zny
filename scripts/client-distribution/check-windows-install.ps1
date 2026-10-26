$ErrorActionPreference = 'Stop'
Add-Type @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class InstallerWindow {
    [DllImport("user32.dll")] public static extern IntPtr GetDlgItem(IntPtr window, int id);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr w, StringBuilder text, uint flags, uint timeout, out IntPtr result);
}
'@

function Check-FinishPage($installer, $destination, $executable) {
    $process = Start-Process -FilePath $installer -ArgumentList "/D=$destination" -PassThru
    try {
        $deadline = [DateTime]::UtcNow.AddSeconds(120)
        $finished = $false
        while ([DateTime]::UtcNow -lt $deadline -and -not $process.HasExited) {
            $process.Refresh()
            $window = $process.MainWindowHandle
            if ($window -ne [IntPtr]::Zero) {
                $button = [InstallerWindow]::GetDlgItem($window, 1)
                $text = New-Object Text.StringBuilder 256
                $result = [IntPtr]::Zero
                $null = [InstallerWindow]::SendMessageTimeout($button, 0xD, [IntPtr]256, $text, 2, 100, [ref]$result)
                if ($text.ToString() -match 'Finish|完成') {
                    $clock = [Diagnostics.Stopwatch]::StartNew()
                    $null = [InstallerWindow]::PostMessage($button, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
                    while ([InstallerWindow]::IsWindowVisible($window) -and $clock.ElapsedMilliseconds -lt 1000) {
                        Start-Sleep -Milliseconds 20
                    }
                    if ([InstallerWindow]::IsWindowVisible($window)) { throw 'Finish left the installer visible while launching the app' }
                    Write-Output "Finish hid the wizard in $($clock.ElapsedMilliseconds) ms"
                    $finished = $true
                    break
                }
                if ($text.ToString() -match 'Next|Install|下一步|安装') {
                    $null = [InstallerWindow]::PostMessage($button, 0xF5, [IntPtr]::Zero, [IntPtr]::Zero)
                }
            }
            Start-Sleep -Milliseconds 100
        }
        if (-not $finished) { throw 'Installer did not reach the finish page' }
        if (-not $process.WaitForExit(30000) -or $process.ExitCode -ne 0) { throw 'Installer did not exit successfully after Finish' }
        $deadline = [DateTime]::UtcNow.AddSeconds(20)
        do {
            $started = @(Get-Process | Where-Object { $_.Path -eq $executable })
            if ($started.Count -gt 0) { break }
            Start-Sleep -Milliseconds 100
        } while ([DateTime]::UtcNow -lt $deadline)
        if ($started.Count -eq 0) { throw 'Finish did not start the installed client' }
    } finally {
        if (-not $process.HasExited) { $process.Kill() }
        Get-Process | Where-Object { $_.Path -eq $executable } | Stop-Process -Force
    }
}
$clients = @(
    @{ Product = 'ba'; Pattern = 'web/apps/desktop/release/Blade-*-x64-Setup.exe'; Exe = 'Blade.exe'; Data = 'Blade' },
    @{ Product = 'pa'; Pattern = 'apps/personal-agent/desktop/release/Personal-Agent-*-x64-Setup.exe'; Exe = 'PersonalAgent.exe'; Data = 'Blade Personal Agent' }
)
foreach ($client in $clients) {
    $installer = @(Get-ChildItem $client.Pattern)
    if ($installer.Count -ne 1) { throw "Expected one $($client.Product) installer" }
    # The interactive directory page appends the product folder if it is absent.
    $destination = Join-Path (Join-Path $env:RUNNER_TEMP "client install $($client.Product)") ([IO.Path]::GetFileNameWithoutExtension($client.Exe))
    $settingsFolder = Join-Path $env:APPDATA $client.Data
    New-Item -ItemType Directory -Force $settingsFolder | Out-Null
    $settings = Join-Path $settingsFolder 'settings.json'
    $saved = '{"serverUrl":"http://127.0.0.1:1","autoUpdate":false,"autoConnect":false,"pairedUserId":null,"paused":false,"autoStartConfigured":true}'
    [IO.File]::WriteAllText($settings, $saved)
    foreach ($pass in 1..2) {
        $process = Start-Process -FilePath $installer[0].FullName -ArgumentList @('/S', "/D=$destination") -PassThru
        if (-not $process.WaitForExit(120000)) { $process.Kill(); throw 'Installer timed out' }
        if ($process.ExitCode -ne 0) { throw "Installer failed: $($process.ExitCode)" }
        $executable = Join-Path $destination $client.Exe
        if (-not (Test-Path $executable)) { throw "Missing installed executable: $executable" }
        # Silent installers may launch the app. Close only this test installation.
        Get-Process | Where-Object { $_.Path -eq $executable } | Stop-Process -Force
        $actual = [IO.File]::ReadAllText($settings) | ConvertFrom-Json
        if ($actual.serverUrl -ne 'http://127.0.0.1:1' -or $actual.autoUpdate -ne $false -or $actual.autoConnect -ne $false) {
            throw 'Installation replaced user preferences'
        }
        $daemon = Join-Path $destination 'resources/daemon/blade.exe'
        if ((Get-FileHash $daemon).Hash -ne (Get-FileHash 'builtin/clis/blade-cli/dist/blade.exe').Hash) {
            throw 'Installed daemon differs from the bundled release binary'
        }
        Write-Output "$($client.Product): installation pass $pass preserved settings and daemon bytes"
    }
    Check-FinishPage $installer[0].FullName $destination $executable
}
