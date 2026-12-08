#requires -Version 5.1
param(
    [Parameter(Mandatory)]
    [Uri]$BaoluoUrl,
    [Parameter(Mandatory)]
    [ValidatePattern('\A[A-Za-z0-9][A-Za-z0-9_-]{0,127}\z')]
    [string]$JobId,
    [Parameter(Mandatory)]
    [string]$FileName,
    [string]$DeliveryDirectory
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

if (!$BaoluoUrl.IsAbsoluteUri -or $BaoluoUrl.Scheme -notin 'http', 'https' -or
    $BaoluoUrl.UserInfo -or $BaoluoUrl.Query -or $BaoluoUrl.Fragment -or $BaoluoUrl.AbsolutePath -ne '/') {
    throw '请填写 Baoluo 的 HTTP 或 HTTPS 站点地址。'
}
$token = [Environment]::GetEnvironmentVariable('BAOLUO_REMAKE_DELIVERY_TOKEN')
if ($token -cnotmatch '\A[A-Za-z0-9._~+/-]+=*\z') {
    throw '请设置 BAOLUO_REMAKE_DELIVERY_TOKEN。'
}
if ($FileName.Length -gt 255 -or $FileName.Trim() -cne $FileName -or
    $FileName.IndexOfAny([IO.Path]::GetInvalidFileNameChars()) -ge 0 -or
    $FileName -notmatch '\A.+\.mp4\z') {
    throw '请填写交付目录中完整的 MP4 文件名。'
}

$deliveryRoot = 'P:\团队空间\包罗\【Agent生成导出-待审】\视频复刻'
$origin = $BaoluoUrl.GetLeftPart([UriPartial]::Authority)
try {
    $target = Invoke-RestMethod -Uri ([Uri]"$origin/api/video-remake/jobs/$JobId/delivery-target") `
        -Headers @{ Authorization = "Bearer $token" } -Method Get -UseBasicParsing -MaximumRedirection 0 -TimeoutSec 30
} catch { throw '无法确认本任务的交付目录，请检查连接和任务状态。' }
if ($null -eq $target -or $null -eq $target.PSObject.Properties['id'] -or
    $null -eq $target.PSObject.Properties['directory'] -or $target.id -cne $JobId -or
    $target.directory -isnot [string]) { throw '本任务的交付目录回执无效。' }
$requestedDirectory = $DeliveryDirectory
$deliveryDirectory = [IO.Path]::GetFullPath($target.directory).TrimEnd('\')
if (![string]::IsNullOrWhiteSpace($requestedDirectory) -and
    [IO.Path]::GetFullPath($requestedDirectory).TrimEnd('\') -ine $deliveryDirectory) {
    throw '提供的交付目录与本任务记录不一致。'
}
if ($deliveryDirectory -ine $deliveryRoot -and
    !$deliveryDirectory.StartsWith($deliveryRoot + '\', [StringComparison]::OrdinalIgnoreCase)) {
    throw '交付目录必须位于视频复刻共享目录中。'
}
if (!(Test-Path -LiteralPath $deliveryDirectory -PathType Container)) {
    throw '无法打开 P 盘复刻交付目录。请检查盘符并重试。'
}
$deliveryFile = Get-ChildItem -LiteralPath $deliveryDirectory -Filter $FileName -File -Force |
    Where-Object Name -CEQ $FileName | Select-Object -First 1
if ($deliveryFile -isnot [IO.FileInfo] -or
    $deliveryFile.Length -eq 0 -or ($deliveryFile.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
    throw '未找到这一名称的有效成片文件。请确认终稿已完整复制到 P 盘并核对文件名。'
}

$request = @{
    Uri = [Uri]"$origin/api/video-remake/jobs/$JobId/deliver"
    Headers = @{ Authorization = "Bearer $token" }
    Method = 'Post'
    ContentType = 'application/json; charset=utf-8'
    Body = [Text.Encoding]::UTF8.GetBytes((@{ filename = $deliveryFile.Name } | ConvertTo-Json -Compress))
    UseBasicParsing = $true
    MaximumRedirection = 0
    TimeoutSec = 30
}

try {
    $receipt = Invoke-RestMethod @request
} catch {
    $response = $_.Exception.PSObject.Properties['Response']
    if ($null -eq $response -or $null -eq $response.Value) {
        throw '未收到 Baoluo 的交付回执。请先查看待办状态，需要时使用同一任务编号和文件名重试。'
    }
    switch ([int]$response.Value.StatusCode) {
        400 { throw 'Baoluo 拒绝了任务编号或文件名。请核对待办与成片后重试。' }
        401 { throw '交付令牌无效。请核对令牌后重试。' }
        403 { throw '交付令牌没有权限。请联系 Baoluo 管理员。' }
        404 { throw '任务或原会话已找不到。请在待办中核对任务编号。' }
        409 { throw '任务当前无法接受这一交付。请在待办中核对状态与已登记文件。' }
        default { throw 'Baoluo 未确认交付。请先查看待办状态，需要时使用同一任务编号和文件名重试。' }
    }
}

if ($null -eq $receipt -or $null -eq $receipt.PSObject.Properties['id'] -or
    $null -eq $receipt.PSObject.Properties['stage'] -or $null -eq $receipt.PSObject.Properties['filename'] -or
    $receipt.id -cne $JobId -or $receipt.stage -cne 'delivered' -or $receipt.filename -cne $deliveryFile.Name) {
    throw 'Baoluo 的回执与本次交付不一致。请先查看待办状态。'
}

Write-Output "Baoluo 已确认交付 $($deliveryFile.Name)"
