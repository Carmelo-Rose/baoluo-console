#requires -Version 5.1
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [Uri]$BaoluoUrl,

    [Parameter(Mandatory)]
    [ValidateNotNullOrEmpty()]
    [string[]]$AllowedRoot
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (-not $BaoluoUrl.IsAbsoluteUri -or $BaoluoUrl.Scheme -notin @('http', 'https') -or $BaoluoUrl.UserInfo) {
    throw 'Enter the Baoluo HTTP or HTTPS site address.'
}

$roots = foreach ($folder in $AllowedRoot) {
    if ($folder -notmatch '\A[A-Za-z]:\\' -or $folder -match '[\x00-\x1f<>"/|?*]' -or $folder.Substring(2).Contains(':')) {
        throw 'Allowed roots must be absolute local or mapped-drive paths.'
    }
    $normalized = [IO.Path]::GetFullPath($folder)
    if (-not [IO.Directory]::Exists($normalized)) { throw "Folder is unavailable: $normalized" }
    $normalized.TrimEnd([char]'\')
}

$installDirectory = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Baoluo\VideoRemake'
[void][IO.Directory]::CreateDirectory($installDirectory)
$opener = Join-Path $installDirectory 'Open-VideoRemakeFolder.ps1'
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'Open-VideoRemakeFolder.ps1') -Destination $opener -Force
$config = @{ origin = $BaoluoUrl.GetLeftPart([UriPartial]::Authority); roots = @($roots) } | ConvertTo-Json
[IO.File]::WriteAllText((Join-Path $installDirectory 'folder-opener.json'), $config, [Text.UTF8Encoding]::new($false))

$protocol = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Classes\baoluo-remake-folder')
try {
    $protocol.SetValue('', 'URL:Baoluo video remake folder')
    $protocol.SetValue('URL Protocol', '')
    $command = $protocol.CreateSubKey('shell\open\command')
    try {
        $powershell = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
        $command.SetValue('', ('"{0}" -NoProfile -NonInteractive -STA -WindowStyle Hidden -File "{1}" "%1"' -f $powershell, $opener))
    } finally {
        $command.Dispose()
    }
} finally {
    $protocol.Dispose()
}
