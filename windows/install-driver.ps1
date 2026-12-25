# Installs the CP210x driver from Windows Update. server.ps1 starts this as administrator.
# Exit codes: 0 installed, 2 not offered, 3 download failed, 4 install failed, 5 Windows Update error.
$ErrorActionPreference = 'Stop'
try {
    $session = New-Object -ComObject Microsoft.Update.Session
    $searcher = $session.CreateUpdateSearcher()
    $searcher.ServerSelection = 2   # Windows Update itself
    $offers = $searcher.Search("IsInstalled=0 and Type='Driver'").Updates
    $update = $offers |
        Where-Object { $_.DriverHardwareID -like 'usb\vid_10c4&pid_ea60*' -and $_.DriverProvider -like 'Silicon Lab*' } |
        Sort-Object DriverVerDate -Descending | Select-Object -First 1
    if (-not $update) { exit 2 }
    if (-not $update.EulaAccepted) { $update.AcceptEula() }

    $batch = New-Object -ComObject Microsoft.Update.UpdateColl
    [void]$batch.Add($update)
    $downloader = $session.CreateUpdateDownloader()
    $downloader.Updates = $batch
    if ($downloader.Download().ResultCode -ne 2) { exit 3 }   # 2 means succeeded
    $installer = $session.CreateUpdateInstaller()
    $installer.Updates = $batch
    if ($installer.Install().ResultCode -ne 2) { exit 4 }
    exit 0
} catch {
    exit 5
}
