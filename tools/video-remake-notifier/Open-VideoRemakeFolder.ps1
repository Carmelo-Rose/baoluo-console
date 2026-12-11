#requires -Version 5.1
param([string]$FolderUri)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$match = [regex]::Match($FolderUri, '\Abaoluo-remake-folder://open/([a-f0-9]{64})/?\z')
if (-not $match.Success) { return }
$ticket = $match.Groups[1].Value
$redeemed = $false
$opened = $false
$failure = $null
try {
    $config = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'folder-opener.json')) | ConvertFrom-Json
    $origin = [Uri]$config.origin
    if (-not $origin.IsAbsoluteUri -or $origin.Scheme -notin @('http', 'https') -or $origin.UserInfo) {
        throw 'Baoluo address is invalid. Run the folder opener setup again.'
    }
    $endpoint = [Uri]($origin.GetLeftPart([UriPartial]::Authority) + '/api/video-remake/directory-open/' + $ticket)
    $request = @{ Uri = $endpoint; UseBasicParsing = $true; MaximumRedirection = 0; TimeoutSec = 10 }
    $reply = Invoke-RestMethod @request -Method Post
    $redeemed = $true
    $directory = $reply.directory
    if ($directory -isnot [string] -or $directory -notmatch '\A[A-Za-z]:\\' -or
        $directory -match '[\x00-\x1f<>"/|?*]' -or $directory.Substring(2).Contains(':')) {
        throw 'Baoluo returned an invalid folder.'
    }
    $directory = [IO.Path]::GetFullPath($directory)
    $allowed = $false
    foreach ($root in @($config.roots)) {
        if ($root -isnot [string] -or $root -notmatch '\A[A-Za-z]:') { continue }
        if ($directory.TrimEnd([char]'\').Equals($root, [StringComparison]::OrdinalIgnoreCase) -or
            $directory.StartsWith(($root + '\'), [StringComparison]::OrdinalIgnoreCase)) {
            $allowed = $true
            break
        }
    }
    if (-not $allowed) { throw 'Baoluo folder is outside the allowed shared folders.' }
    if ($reply.createDirectory -is [bool] -and $reply.createDirectory -and -not [IO.Directory]::Exists($directory)) {
        $parent = [IO.Path]::GetDirectoryName($directory)
        if ($null -ne $parent -and [IO.Directory]::Exists($parent)) {
            [void][IO.Directory]::CreateDirectory($directory)
        }
    }
    if (-not [IO.Directory]::Exists($directory)) { throw 'Shared folder is unavailable on this computer.' }

    $explorer = Join-Path $env:WINDIR 'explorer.exe'
    Start-Process -FilePath $explorer -ArgumentList ('"' + $directory.TrimEnd([char]'\') + '\."')
    $opened = $true
} catch {
    $failure = $_.Exception.Message
} finally {
    if ($redeemed) {
        try {
            $body = @{ opened = $opened } | ConvertTo-Json -Compress
            [void](Invoke-RestMethod @request -Method Put -ContentType 'application/json' -Body $body)
        } catch {
            Write-Warning 'Baoluo did not receive confirmation from Windows.'
        }
    }
}

if ($null -ne $failure) {
    Add-Type -AssemblyName System.Windows.Forms
    [void][System.Windows.Forms.MessageBox]::Show($failure, 'Baoluo video remake', 'OK', 'Warning')
}
