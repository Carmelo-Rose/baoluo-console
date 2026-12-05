#requires -Version 5.1
param(
    [Parameter(Mandatory)]
    [Uri]$BaoluoUrl,
    [ValidateRange(5, 300)]
    [int]$PollSeconds = 15,
    [string]$TokenFile,
    [string]$NotificationAppId,
    [switch]$Once
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-TextHash([string]$Text) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($Text))
        return [BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant()
    } finally {
        $sha.Dispose()
    }
}

function Read-JobIds($Entries) {
    if ($Entries -isnot [array]) {
        throw '任务列表格式无效。'
    }
    $ids = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($id in $Entries) {
        if ($id -isnot [string] -or $id -cnotmatch '\A[A-Za-z0-9._:-]{1,128}\z') {
            throw '任务编号格式无效。'
        }
        [void]$ids.Add($id)
    }
    return ,$ids
}

function Write-State([string]$Path, [Collections.Generic.HashSet[string]]$PendingIds) {
    $temporaryPath = "$Path.tmp"
    $document = @{ ids = @($PendingIds) } | ConvertTo-Json -Compress
    [IO.File]::WriteAllText($temporaryPath, $document, [Text.UTF8Encoding]::new($false))
    if ([IO.File]::Exists($Path)) {
        [IO.File]::Replace($temporaryPath, $Path, [System.Management.Automation.Language.NullString]::Value)
    } else {
        [IO.File]::Move($temporaryPath, $Path)
    }
}

function Get-PendingJobs([Uri]$Url, [hashtable]$Headers) {
    try {
        $request = @{
            Uri = $Url
            Headers = $Headers
            Method = 'Get'
            UseBasicParsing = $true
            MaximumRedirection = 0
            TimeoutSec = 10
        }
        $reply = Invoke-RestMethod @request
    } catch {
        $response = $_.Exception.PSObject.Properties['Response']
        if ($null -ne $response -and $null -ne $response.Value) {
            $status = [int]$response.Value.StatusCode
            if ($status -in 401, 403) {
                throw [UnauthorizedAccessException]::new('Baoluo 拒绝了提醒令牌。请核对令牌后重启。')
            }
            throw "Baoluo 任务查询失败（HTTP $status）。"
        }
        throw '暂时无法连接 Baoluo。'
    }

    if ($null -eq $reply -or $null -eq $reply.PSObject.Properties['jobs'] -or $reply.jobs -isnot [array]) {
        throw 'Baoluo 返回了无效的任务列表。'
    }
    $jobs = [Collections.Generic.Dictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach ($job in $reply.jobs) {
        if ($null -eq $job -or $null -eq $job.PSObject.Properties['id']) {
            throw 'Baoluo 返回了缺少编号的任务。'
        }
        $id = $job.id
        if ($id -isnot [string] -or $id -cnotmatch '\A[A-Za-z0-9._:-]{1,128}\z' -or $jobs.ContainsKey($id)) {
            throw 'Baoluo 返回了无效或重复的任务编号。'
        }
        $path = '/video-remake/inbox'
        if ($null -ne $job.PSObject.Properties['openPath']) {
            $path = $job.openPath
            if ($path -isnot [string] -or $path -cnotmatch '\A/video-remake/daily/\d{4}-\d{2}-\d{2}\z') {
                throw 'Baoluo 返回了无效的待办地址。'
            }
        }
        $jobs.Add($id, $path)
    }
    return ,$jobs
}

function Get-ToastNotifier {
    $appIds = if ($NotificationAppId) { @($NotificationAppId) } else {
        @('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe',
          'Microsoft.PowerShell_8wekyb3d8bbwe!App')
    }
    foreach ($appId in $appIds) {
        $notifier = [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId)
        try {
            $setting = $notifier.get_Setting()
        } catch {
            $errorDetail = $_.Exception
            while ($null -ne $errorDetail.InnerException) { $errorDetail = $errorDetail.InnerException }
            if ($errorDetail.HResult -eq -2147023728) { continue }
            throw
        }
        if ($setting.ToString() -ne 'Enabled') {
            throw 'Windows 通知当前不可用。请检查系统通知设置。'
        }
        return $notifier
    }
    throw '找不到可用的 Windows 通知程序。请安装 PowerShell，或使用 NotificationAppId 指定已注册的程序。'
}

function Show-PendingToast([string[]]$JobIds, [Uri]$InboxUrl, [string]$SourceId) {
    $notifier = Get-ToastNotifier

    $link = [System.Security.SecurityElement]::Escape($InboxUrl.AbsoluteUri)
    $document = New-Object Windows.Data.Xml.Dom.XmlDocument
    $document.LoadXml(@"
<toast activationType="protocol" launch="$link">
  <visual><binding template="ToastGeneric"><text>Baoluo · 复刻待办</text><text>有 $($JobIds.Length) 条新的复刻任务。</text></binding></visual>
  <actions><action content="查看待办" activationType="protocol" arguments="$link"/></actions>
</toast>
"@)
    $toast = [Windows.UI.Notifications.ToastNotification]::new($document)
    $toast.Group = $SourceId
    $toast.Tag = (Get-TextHash ($JobIds -join [Environment]::NewLine)).Substring(0, 16)
    $notifier.Show($toast)
}

if ($PSVersionTable.PSEdition -ne 'Desktop') {
    throw '请使用 Windows PowerShell 5.1 运行此脚本。'
}
if (!$BaoluoUrl.IsAbsoluteUri -or $BaoluoUrl.Scheme -notin 'http', 'https' -or
    $BaoluoUrl.UserInfo -or $BaoluoUrl.Query -or $BaoluoUrl.Fragment -or $BaoluoUrl.AbsolutePath -ne '/') {
    throw '请填写 Baoluo 的 HTTP 或 HTTPS 站点地址。'
}
$token = if ($TokenFile) {
    [IO.File]::ReadAllText($TokenFile).Trim()
} else {
    [Environment]::GetEnvironmentVariable('BAOLUO_REMAKE_NOTIFICATION_TOKEN')
}
if ($token -cnotmatch '\A[A-Za-z0-9._~+/-]+=*\z') {
    throw '请检查提醒令牌文件或 BAOLUO_REMAKE_NOTIFICATION_TOKEN。'
}

[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

$origin = $BaoluoUrl.GetLeftPart([UriPartial]::Authority)
$pollUrl = [Uri]"$origin/api/video-remake/notifications"
$headers = @{ Authorization = "Bearer $token" }
$stateDir = Join-Path $env:LOCALAPPDATA 'Baoluo\video-remake-notifier'
[void][IO.Directory]::CreateDirectory($stateDir)
$source = Get-TextHash $origin
$statePath = Join-Path $stateDir "$source.json"
$lockPath = Join-Path $stateDir "$source.lock"
try {
    $instanceLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch [IO.IOException] {
    throw '无法锁定本机提醒记录。请检查是否已运行此站点的提醒程序。'
}

try {
    $known = Read-JobIds @()
    if ([IO.File]::Exists($statePath)) {
        try {
            $state = [IO.File]::ReadAllText($statePath) | ConvertFrom-Json
            $known = Read-JobIds $state.ids
        } catch {
            throw "无法读取本机提醒记录 $statePath"
        }
    }

    do {
        try {
            $jobs = Get-PendingJobs $pollUrl $headers
            $pending = Read-JobIds @($jobs.Keys)
            if (!$pending.SetEquals($known)) {
                $newIds = @($pending | Where-Object { !$known.Contains($_) } | Sort-Object -CaseSensitive)
                if ($newIds.Length -gt 0) {
                    foreach ($day in ($newIds | Group-Object { $jobs[$_] })) {
                        Show-PendingToast @($day.Group) ([Uri]::new([Uri]$origin, [string]$day.Name)) $source.Substring(0, 16)
                    }
                }
                Write-State $statePath $pending
                $known = $pending
            }
        } catch [UnauthorizedAccessException] {
            throw
        } catch {
            if ($Once) { throw }
            Write-Warning $_.Exception.Message
        }
        if (!$Once) { Start-Sleep -Seconds $PollSeconds }
    } while (!$Once)
} finally {
    $instanceLock.Dispose()
}
