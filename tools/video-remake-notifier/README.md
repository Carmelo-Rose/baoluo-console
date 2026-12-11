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

通知使用已注册的 Windows PowerShell 或 PowerShell 应用标识，优先使用前者。也可用 `-NotificationAppId` 指定其他已注册的 Windows 通知应用标识；对应应用的通知须在系统设置中启用。

提醒接口为 `GET /api/video-remake/notifications`，使用专用 Bearer 令牌。启用 Jalen 接单时，日会话确认任务后会带上 `openPath`，点击后打开当日的复刻会话；共享工作目录不可用时，卡片显示素材准备中并等待重试。登录过期后会先进入登录页，再回到目标会话。旧任务仍打开同站点的 `/video-remake/inbox`。

如需在服务机开机后持续提醒，在负责人登录的 Windows 桌面会话中配置「用户登录时」的任务计划程序，选择「只在用户登录时运行」。程序使用 `powershell.exe`，参数为 `-NoProfile -NonInteractive -File <notify.ps1 完整路径> -BaoluoUrl <站点地址> -TokenFile <提醒令牌文件完整路径>`。令牌文件只允许负责人的 Windows 账户读取。提醒程序只读任务摘要，负责人打开 Codex 后手动发送任务说明。

## 从工作台打开共享目录

在使用工作台的 Windows 账户下完成一次设置。准备 Baoluo 站点地址、`videoRemake.jalen.workClientDir` 和 `videoRemake.jalen.deliveryClientDir` 对应的本机盘符路径。目录必须已经映射且本机可访问。站点提供 HTTPS 时使用 HTTPS。

```powershell
& '.\tools\video-remake-notifier\Register-VideoRemakeFolderOpener.ps1' `
    -BaoluoUrl 'https://baoluo.example.com' `
    -AllowedRoot @('P:\复刻\素材', 'P:\复刻\交付')
```

用同一 Windows 账户打开 Baoluo 管理员工单卡。点「素材目录」或「交付目录」后，首次使用时按浏览器提示允许打开 Baoluo 组件。Windows 文件资源管理器进入对应目录。安装按 Windows 用户保存一个 Baoluo 站点。更换站点或共享盘路径时重新运行安装脚本。

目录请求由当前登录的负责人授权，Gateway 发出短期、一次性的打开凭据。组件通过安装时配置的站点取得目录，只打开允许范围内的路径。目录未映射或组件未安装时，工单卡显示重试提示。

## 交付终稿

你确认「交付」后，把验收通过的终稿存入任务卡显示的租户交付目录，再在能打开 P 盘的本机 PowerShell 运行回传。使用待办里的任务编号和 P 盘中的实际文件名。脚本从 Gateway 查询任务对应目录，核对该目录下的文件，再把文件名和目录发回租户原会话。旧任务继续使用原目录。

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
