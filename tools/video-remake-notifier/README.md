# Baoluo 复刻待办 Windows 提醒

在负责人已登录的 Windows 桌面运行此脚本。新待办会进入 Windows 通知中心，点击通知或「查看待办」打开默认浏览器中的 Baoluo 待办。脚本只读取待处理任务编号，用户在 Codex 手动启动复刻。

用 Windows PowerShell 5.1 运行。把 `$baoluoUrl` 换成 Baoluo 站点地址，并在提示时输入专用的只读提醒令牌。站点提供 HTTPS 时使用 HTTPS。

```powershell
$baoluoUrl = 'https://baoluo.example.com'
$notificationCredential = Read-Host 'Baoluo 提醒令牌' -AsSecureString
$env:BAOLUO_REMAKE_NOTIFICATION_TOKEN = [pscredential]::new('baoluo', $notificationCredential).GetNetworkCredential().Password
try {
    & '.\tools\video-remake-notifier\notify.ps1' -BaoluoUrl $baoluoUrl
} finally {
    Remove-Item Env:\BAOLUO_REMAKE_NOTIFICATION_TOKEN
}
```

脚本默认每 15 秒查询一次。加 `-Once` 可只查询一次，便于在测试环境验证。每个站点的数据保存在 `%LOCALAPPDATA%\Baoluo\video-remake-notifier`，重启后只提醒新增待办。第一次查询会合并提示当前待处理的任务。按 `Ctrl+C` 停止脚本。Baoluo 网页关闭时，Windows 提醒仍由该脚本接收。

提醒接口为 `GET /api/video-remake/notifications`，使用专用 Bearer 令牌，返回包含全部当前待办的 JSON 对象，例如 `{"jobs":[{"id":"job-1","mode":"product","createdAt":"2026-12-04T00:00:00Z"}]}`。通知点击目标为同站点的 `/video-remake/inbox`。

## 交付终稿

你确认「交付」后，把验收通过的终稿存入 `P:\团队空间\包罗\【Agent生成导出-待审】\视频复刻`，再在能打开 P 盘的本机 PowerShell 运行回传。使用待办里的任务编号和 P 盘中的实际文件名。Baoluo 根据任务记录把文件名和目录发回租户原会话。

```powershell
$baoluoUrl = 'https://baoluo.example.com'
$deliveryCredential = Read-Host 'Baoluo 交付令牌' -AsSecureString
$env:BAOLUO_REMAKE_DELIVERY_TOKEN = [pscredential]::new('baoluo', $deliveryCredential).GetNetworkCredential().Password
try {
    & '.\tools\video-remake-notifier\Publish-VideoRemakeDelivery.ps1' -BaoluoUrl $baoluoUrl `
        -JobId '此处填任务编号' -FileName '07-换产品-15秒.mp4'
} finally {
    Remove-Item Env:\BAOLUO_REMAKE_DELIVERY_TOKEN
}
```

回传接口为 `POST /api/video-remake/jobs/:jobId/deliver`，只提交 `{"filename":"07-换产品-15秒.mp4"}`。交付令牌独立于提醒令牌，脚本只检查终稿文件，不上传视频数据。回执丢失时先查看待办状态，再以同一任务编号和文件名重试。
