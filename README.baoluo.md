# Baoluo administration

### Product feedback

Members submit issues and suggestions from Settings and can refresh their own status list. The tenant Gateway serves `GET` and `POST /api/baoluo/product-feedback` on the tenant origin. Its login cookie identifies the account. The `X-Feedback-Scope` header must match the account scope supplied to the tenant process through `DSH_GATEWAY_TENANT_SCOPE`. An older Gateway without this scope leaves the new Settings section hidden.

Administrators use **反馈与评价** to review the description, optional screenshot and status. The member sees the status only, without administrator tags or remarks. Product reports do not affect message ratings. Preserve the Gateway state directory containing `feedback-triage.json` and its sibling `feedback-triage.json.products` directory together when backing up or migrating. Screenshots are stored separately from the list metadata. Removing and recreating an account with a new principal isolates it from the previous account's reports.

The Console exposes `/api/baoluo/*` behind its independent administrator session. Its backend signs requests to `http://127.0.0.1:<management-port>/internal/admin/v1`. The browser cannot supply the Gateway's credential or trusted administrator identity.

Supported operations include users, roles, feature/entitlement settings, templates, Luopan configuration, tenant status/logs/restarts, login links, product-template usage, and audit data. Gateway owns the business data and policy overlays; Console owns administrator accounts, sessions, and operations history.

The model-management page stores a write-only Qianwen API key and independent drafts for the conversation, image and video analysis, Dewu matching, product compliance, and product-angle routes. Saving a draft does not change tenants: an administrator must publish it, and running tenant backends must be restarted to use the published configuration. The page reports observed configuration as a hint, not as a guarantee of the effective route. Free quota and billing remain owned by the Qianwen platform. The key is stored on the Gateway host: tenants running under the same operating-system account are not isolated from that account's files. See [Gateway upgrade instructions](gateway/README.md) before replacing an existing deployment.

The conversation model picker can be enabled per tenant through `/api/baoluo/models/selection`. Its ordered allowlist takes effect from the Gateway state file without publishing a model draft or restarting tenant backends. Requests use the shared Gateway administrator ETag; the Console sends this endpoint to the Gateway even when `baoluo.model_admin_url` points to a standalone model-draft service.

Project controls use ConsoleAgent's WebSocket connection. The current agent process manager is Windows-specific. Linux integration can exercise the Console/Gateway/DSH API path with no agent; service-control testing requires a separately reviewed Linux process-manager adjustment.

The proxy-health page checks the addresses configured under `proxy_health.targets` in the private Console configuration. Each target has `ip` and `label` fields; the example configuration leaves the list empty. Before upgrading an existing installation that used built-in targets, copy every current target and label into that private configuration and verify the list before restarting Console. An empty list produces a warning and no registration checks. Target addresses and probe credentials must not be committed. Optional egress probes use the separate local `probe/` files and are disabled by default.

Administrator menu visibility controls navigation only and does not restrict API access. New or changed Console administrator passwords must contain at least 12 characters; existing shorter passwords remain usable for login. A member's explicit default-password reset does not invalidate existing business sessions.

## 租户使用情况

在 React 管理台的「用量」打开租户详情，展开「使用情况」。默认查询近 7 天，可选择今天、近 30 天或自选区间。查询仅在管理员打开面板或主动查询时发起。失败记录有流程标识时可查看脱敏步骤。事件次数包含入口、提交和结果，同一任务可以产生多条事件。平均耗时只包括有耗时的完成记录。

「采集设置」分别保存全局默认和本租户设置。全局或租户总开关关闭时，该租户全部模块停采。模块默认继承全局，租户可以独立覆盖。两级设置分别保存在用量租户根目录的 `analytics-defaults.json` 和租户目录的 `storages/analytics-policy.json`。路径必须和 DSH 实例看到的目录一致。管理员保存后，运行中的插件约每 3 秒读取一次。策略只控制已启用的产品分析服务，无法启动被部署配置禁用的插件。

体验查询以只读方式访问该租户的 `storages/analytics.sqlite`。需要 DSH 版本 2 的分析库结构，升级前缺失的模块信息无法还原。明细窗口为 90 天，超出窗口不展示跨日去重人数和任务结果。已知丢失数不涵盖所有断线、存储故障或进程退出。个人库与共享盘的取用位置和原始来源是同一批记录的不同维度，不能相加。复制、发起下载和最后在外部实际使用之间没有可确认的等价关系。

新事件 `ux.action` 不进入原用量归档的事件明细。原生图等既有事件沿用原归档方式。部署前在隔离租户验证跨租户开关继承、停采、只读查询、失败脱敏与前后端版本匹配，不对生产租户做故障注入。
