# 验收记录

验收日期：2026-09-30，按用户所在 America/Los_Angeles 时区记录。

生产入口已切换至 `http://192.168.1.198:8090`，业务入口保留 9090，管理 API 仅监听 `127.0.0.1:9091`。旧 `/__gw/admin` 返回 302 指向统一管理台，公开端口上的管理 API 返回 404。错误服务凭据返回 401，伪造身份、篡改请求体和重放请求被拒绝。管理写请求拒绝跨站或缺少 Origin 的请求。

原业务成员 102 人、角色 5 个、功能 6 项。`users.yaml` 与上线前备份的 SHA256 一致。租户数据留在 `D:\hyk_sort\dsh-lan\tenants`，没有迁移 Baoluo 数据库。当前真实租户已通过新 Gateway 的进程启动器运行已安装的 DSH profile，管理页显示就绪；商品套图、得物和罗盘模块正常激活。3080 仍由原开发进程 PID 38860 提供服务。

原 PostgreSQL 的 207 条运维记录已导出备份并幂等迁入 SQLite。项目启停通过两台原 ConsoleAgent 完成，操作者和结果写入本地 SQLite。Gateway 停机时重新登录管理台和查看独立管理员页的浏览器场景已验证。PostgreSQL 不可达通过无效 DATABASE_URL 的隔离测试验证，未停止公司的生产 PostgreSQL 服务。

独立管理员通过初始化命令创建，未自动授予任何 Baoluo 业务角色运维权限。会话绑定管理员的随机会话代次；旧业务账号会话、同名账号的旧会话和改密前的认证结果不能换取新的管理会话。停用或改密撤销全部会话，最后一个启用管理员不能停用。

Gateway 配置写入使用串行操作及 ETag/If-Match，并发使用同一旧版本的两个写请求分别返回成功和 409。日志路径遍历被拒绝。覆盖了后端握手失败、进程退出后的迟到日志、WebSocket 重置、端口冲突和重复监听。构建后的进程启动器测试及真实 DSH 烟测确认：Gateway IPC 消失后，租户进程结束；烟测端口已释放，生产仅保留一组 Gateway 和真实租户。重复 CLI 启动退出 1，未改变生成角色文件。

验证结果：Gateway 206 项测试通过；构建后的启动器测试 1 项通过；Console 2 个完整安全/故障场景通过；DSH 相关测试 8 项通过；DSH 文档快速检查 20 项和文档同步检查 44 项通过；Gateway TypeScript 检查、构建、DSH 变更文件的 Oxlint 及 Git diff 检查通过。真实产物测试使用 plain Node 与安装后的 `dsh` CLI，没有 tsx 启动 hook，也没有 DSH 工作区链接。

浏览器验证覆盖独立登录、项目状态及服务日志、成员筛选和姓名修改、角色功能保存、罗盘工作区修改、模板、审计、Gateway 停机及重新登录，以及生产成员与真实租户状态。会修改业务配置的操作在隔离测试数据中执行，生产界面进行只读核验。截图和演示 GIF 在 `evidence/` 中。

生产程序分别位于 `D:\hyk_sort\releases\baoluo-console-20260930`、`baoluo-gateway-20260930` 和 `baoluo-dsh-runtime-20260930`。运行依赖包含 DSH `0.2.0-rc.1` 与 `baoluo-deployment-bundle@1.0.0`，保存了 tarball、package-lock 和 provenance。DSH 生产源码基线在服务机的 `baoluo-production-baseline-20260930` 分支中，包含生产未提交差异与完整构建需要的 CSS 声明。

上线前的配置、状态、程序、计划任务、Console SQLite、PostgreSQL 运维历史和租户文件备份曾位于 `D:\hyk_sort\backups\baoluo-control-20260930`，已于 2026-10-05 删除。活跃后端日志文件被排除在租户归档之外；回滚不恢复该归档覆盖新业务数据。两个旧 Gateway 计划任务均已禁用，由 ConsoleAgent 独占服务启动。

当前仍共用 Windows 账号，操作系统隔离方式与上线前相同。尚未执行生产回滚；回滚流程见配套说明。

## 2026-10-08 Issue #24 增量部署

部署 release：Gateway `D:\hyk_sort\releases\baoluo-gateway-20261008-issue24`，DSH runtime `D:\hyk_sort\releases\baoluo-dsh-runtime-20261008-issue24`。ConsoleAgent 项目定义与 `dsh-lan\config\gateway.config.yaml` 已切换到新路径；旧 release 保留作为回退点，租户、用户、会话、管理员、审计和业务配置未迁移。

Gateway 新增无需登录的 `GET /__gw/status`，生产核验返回 `200 {"gateway":true}`，不含身份字段；未认证的 `GET /__gw/whoami` 返回登录重定向。DSH 插件管理侧栏先读取状态标记，再按现有 `whoami.console` 管理员标记注册入口；身份加载失败时保持隐藏，独立 Web 无 Gateway 路由时保留入口。部署的 `ui-plugin-manager@0.2.1-alpha.1` tarball、package-lock 与 provenance 均记录在新 runtime release 中。

验证：DSH 浏览器定向测试 5 项、客户端 i18n 检查和完整构建通过；Gateway 定向测试 19 项、类型检查和构建通过。隔离 Gateway 烟测及服务机状态接口核验通过。管理台浏览器的管理员/成员截图未由本次部署自动采集，待用户现场验收。
