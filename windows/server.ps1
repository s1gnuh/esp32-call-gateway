# Local helper for the call recorder. Serves the web app on this computer only and
# installs the CP210x USB driver when asked. Works with Windows PowerShell 5.1.
param([int]$Port = 8765, [switch]$NoBrowser, [string]$Downloads)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'app')) + [IO.Path]::DirectorySeparatorChar
$types = @{ '.html' = 'text/html; charset=utf-8'; '.js' = 'text/javascript; charset=utf-8'; '.css' = 'text/css; charset=utf-8'
            '.json' = 'application/json'; '.bin' = 'application/octet-stream'; '.txt' = 'text/plain; charset=utf-8' }

function Get-UsbBoards {
    $chips = @{ '10C4' = 'CP210x'; '1A86' = 'CH340'; '0403' = 'FTDI'; '303A' = 'ESP32 USB' }
    $found = @()
    foreach ($d in Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue) {
        if ($d.InstanceId -notmatch '^USB\\VID_([0-9A-F]{4})&PID_([0-9A-F]{4})') { continue }
        $vid = $Matches[1]
        if (-not $chips.ContainsKey($vid)) { continue }
        # Problem 28 means that no driver is installed for the device.
        $found += @{ name = $chips[$vid]; driver = ($d.Problem -ne 28 -and "$($d.Problem)" -ne 'CM_PROB_FAILED_INSTALL')
                     canInstall = ($vid -eq '10C4') }
    }
    $found
}

# Returns 'ok' or a reason the web app can explain.
function Install-Cp210x {
    try {
        # Windows shows its administrator prompt here.
        $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList `
            '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$(Join-Path $PSScriptRoot 'install-driver.ps1')`""
    } catch { return 'declined' }
    switch ($p.ExitCode) { 0 { return 'ok' } 2 { return 'not-offered' } 3 { return 'download' } 4 { return 'install' } }
    return 'windows-update'
}

# ---- updates: a newer GhiAmCuocGoi.zip in the Downloads folder ----
Add-Type -AssemblyName System.IO.Compression.FileSystem
if (-not $Downloads) {
    $shell = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue
    $Downloads = $shell.'{374DE290-123F-4565-9164-39C4925E467B}'
    if (-not $Downloads) { $Downloads = Join-Path $env:USERPROFILE 'Downloads' }
}
$current = [version](Get-Content (Join-Path $root 'version.json') -Raw | ConvertFrom-Json).version

function Get-ZipVersion([string]$path) {
    $zip = $null
    try {
        $zip = [IO.Compression.ZipFile]::OpenRead($path)
        $entry = $zip.GetEntry('GhiAmCuocGoi/app/version.json')
        if (-not $entry) { return $null }
        $reader = New-Object IO.StreamReader($entry.Open())
        return [version]($reader.ReadToEnd() | ConvertFrom-Json).version
    } catch { return $null } finally { if ($zip) { $zip.Dispose() } }
}

function Find-Update {
    $best = $null
    foreach ($f in Get-ChildItem $Downloads -Filter 'GhiAmCuocGoi*.zip' -ErrorAction SilentlyContinue) {
        $v = Get-ZipVersion $f.FullName
        if ($v -and $v -gt $current -and (-not $best -or $v -gt $best.version)) { $best = @{ version = $v; path = $f.FullName } }
    }
    return $best
}

function Install-Update($update) {
    $dir = Join-Path ([IO.Path]::GetTempPath()) ('ghiam-' + [Guid]::NewGuid())
    try {
        [IO.Compression.ZipFile]::ExtractToDirectory($update.path, $dir)
        $new = Join-Path $dir 'GhiAmCuocGoi'
        foreach ($need in 'server.ps1', 'app/index.html', 'app/app.js', 'app/firmware/manifest.json') {
            if (-not (Test-Path (Join-Path $new $need))) { throw "the update is incomplete: $need" }
        }
        # Start.bat is running right now, and cmd reads it while it runs, so it stays as it is.
        Get-ChildItem $new | Where-Object Name -ne 'Start.bat' | Copy-Item -Destination $PSScriptRoot -Recurse -Force
    } finally {
        Remove-Item $dir -Recurse -Force -ErrorAction SilentlyContinue
    }
    try {
        Add-Type -AssemblyName Microsoft.VisualBasic
        [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($update.path, 'OnlyErrorDialogs', 'SendToRecycleBin')
    } catch { }
}

function Send-Bytes($res, [int]$code, [string]$type, [byte[]]$bytes) {
    $res.StatusCode = $code
    $res.ContentType = $type
    $res.Headers['Cache-Control'] = 'no-store'
    $res.ContentLength64 = $bytes.Length
    $res.OutputStream.Write($bytes, 0, $bytes.Length)
}
function Send-Json($res, [int]$code, $value) {
    Send-Bytes $res $code 'application/json' ([Text.Encoding]::UTF8.GetBytes((ConvertTo-Json $value -Depth 4 -Compress)))
}

function Start-Listener {
    $l = New-Object Net.HttpListener
    $l.Prefixes.Add("http://localhost:$Port/")
    try { $l.Start(); return $l } catch { return $null }
}
$url = "http://localhost:$Port/"
$listener = Start-Listener
if (-not $listener) {
    # An earlier copy of this app is still open. Close it, so the browser gets this version.
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe'" -ErrorAction SilentlyContinue |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -match 'GhiAmCuocGoi.*\\server\.ps1' } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Start-Sleep 1
    $listener = Start-Listener
}
if (-not $listener) { Write-Host "Port $Port is used by another program. Close it and run Start.bat again."; exit 1 }
if (-not $NoBrowser) {
    # Web Serial needs Chrome or Edge, whatever the default browser is.
    try { Start-Process chrome $url } catch { try { Start-Process msedge $url } catch { Start-Process $url } }
}
Write-Host "Call recorder: $url"
Write-Host 'Keep this window open while you use it. Press Ctrl+C to stop.'

$restart = $false
while ($listener.IsListening -and -not $restart) {
    $ctx = $listener.GetContext()
    $req = $ctx.Request
    $res = $ctx.Response
    try {
        $path = $req.Url.AbsolutePath
        if ($path -eq '/api/usb' -and $req.HttpMethod -eq 'GET') {
            Send-Json $res 200 @{ devices = @(Get-UsbBoards) }
        } elseif ($path -eq '/api/driver' -and $req.HttpMethod -eq 'POST') {
            # Other web sites cannot send this header here, so they cannot start an install.
            if ($req.Headers['X-Gateway'] -ne '1') { Send-Json $res 403 @{ result = 'forbidden' } }
            else {
                $result = Install-Cp210x
                if ($result -notin 'ok', 'declined') { Start-Process 'ms-settings:windowsupdate-optionalupdates' }
                Send-Json $res 200 @{ result = $result }
            }
        } elseif ($path -eq '/api/update' -and $req.HttpMethod -eq 'GET') {
            $update = Find-Update
            Send-Json $res 200 @{ current = "$current"; available = $(if ($update) { "$($update.version)" } else { $null }) }
        } elseif ($path -eq '/api/update' -and $req.HttpMethod -eq 'POST') {
            if ($req.Headers['X-Gateway'] -ne '1') { Send-Json $res 403 @{ ok = $false } }
            else {
                $update = Find-Update
                try {
                    if (-not $update) { throw 'no update found' }
                    Install-Update $update
                    Send-Json $res 200 @{ ok = $true }
                    $restart = $true
                } catch {
                    Write-Host "Update failed: $($_.Exception.Message)"
                    Send-Json $res 200 @{ ok = $false }
                }
            }
        } else {
            $name = [Uri]::UnescapeDataString($path).TrimStart('/')
            if (-not $name) { $name = 'index.html' }
            $file = [IO.Path]::GetFullPath((Join-Path $root $name))
            if ($file.StartsWith($root, [StringComparison]::OrdinalIgnoreCase) -and [IO.File]::Exists($file)) {
                $type = $types[[IO.Path]::GetExtension($file)]
                if (-not $type) { $type = 'application/octet-stream' }
                Send-Bytes $res 200 $type ([IO.File]::ReadAllBytes($file))
            } else {
                Send-Json $res 404 @{ message = 'not found' }
            }
        }
    } catch {
        Write-Host "Request failed: $($_.Exception.Message)"
    } finally {
        try { $res.Close() } catch { }
    }
}
$listener.Stop()
exit 42   # Start.bat starts the new version
