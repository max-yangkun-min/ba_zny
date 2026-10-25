$ErrorActionPreference = 'Stop'
$clients = @(
    @{ Product = 'ba'; Pattern = 'web/apps/desktop/release/Blade-*-x64-Setup.exe'; Exe = 'Blade.exe'; Data = 'Blade' },
    @{ Product = 'pa'; Pattern = 'apps/personal-agent/desktop/release/Personal-Agent-*-x64-Setup.exe'; Exe = 'PersonalAgent.exe'; Data = 'Blade Personal Agent' }
)
foreach ($client in $clients) {
    $installer = @(Get-ChildItem $client.Pattern)
    if ($installer.Count -ne 1) { throw "Expected one $($client.Product) installer" }
    $destination = Join-Path $env:RUNNER_TEMP "client install $($client.Product)"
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
}
