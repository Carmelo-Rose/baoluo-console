# Baoluo Gateway

独立 Node 服务，公开业务入口默认 9090，正式管理 API 仅绑定 `127.0.0.1:9091/internal/admin/v1`。Baoluo 用户、角色、功能、权益、生成 overlay、登录链接、设置与审计由 Gateway 独占写入。Console 使用独立管理员与专用服务凭据；业务角色不能登录运维管理台。已验证的租户身份通过 `GET /__gw/whoami` 返回；无需登录的 `GET /__gw/status` 只标记此 Gateway 部署，不返回身份，也不授予访问权限。

## 账号后端冷启动

登录成功后的跳转、刷新，以及重新打开页面，如果该账号的后端还没就绪，网关立刻返回等待页，而不是空白挂起。等待页正中是 Baoluo 字样和三个跳动圆点（SpinKit three-bounce，MIT，许可声明写在页面里）。页面加载后只请求一次 `POST /__gw/prepare`。成功后浏览器跳回原来的路径、查询参数和片段，下一次请求由已就绪的后端应答。后端本来就在运行时，文档请求直接代理，不插入等待页。

`POST /__gw/prepare` 只认当前会话账号，内部调用 `Supervisor.ensureReady`。同一账号多个标签页的并发请求共享这一次启动，不会再排队重试。查询参数或正文里的 `user` 如果不是当前账号，返回 403，并且不会启动或查询那个账号，也不会顺带启动当前账号。未登录或会话过期返回 401。后端池已满且没有可回收的空闲后端时返回 503，并带 `Retry-After: 30`。启动失败，或超过既有的 `backends.startupTimeoutSeconds`，返回 502。这三种结果都会停掉动画：失败和繁忙可以重试或重新登录，登录过期只去登录页，不会自动重新提交登录表单。不显示百分比。

不新增配置项，也不改变空闲回收和启动超时。以后发布到服务机时，替换网关程序并重启网关进程即可；新路由是 `POST /__gw/prepare`，`gateway.config.yaml` 不用改。

`features.yaml` 的 `kind` 支持 `chip`、`tool` 与 `service`，分别对应输入框入口、agent 工具和后台服务功能；部署中不再受此功能开关管理的共享基础行列在 `unmanagedRows`。

安装与构建：`npm ci`、`npm run build`；启动：`node dist/bin.js serve`。设置 `DSH_GATEWAY_DATA` 后，配置、用户和签名密钥读取 `<data>/config`，管理状态读取 `<data>/state`，租户数据原地使用 `<data>/tenants`。必须事先生成至少 32 字符的 `internalAdmin.credentialFile`；Console 与 Gateway 读取同一专用凭据，浏览器只持有 HttpOnly 管理会话。

`harness.repoRoot` 指向独立 DSH 安装目录，`harness.cli` 默认为 `node_modules/@deepseek-ai/dsh/lib/bin.js`。租户以固定版本安装产物启动 `dsh web` profile，传入本项目维护的 `bundle/product-pipeline.cordis.yml`、`tenant.cordis.patch.yml` 和角色 overlay。Gateway 无 DSH 工作区模块依赖；运行时不使用 tsx 或 DSH 源码路径。`dist/tenant-runner.js` 使用 IPC 监视 Gateway，Gateway 意外退出时结束其 DSH 子进程树。

管理请求使用 Bearer 服务凭据以及 HMAC-SHA256 签名。签名按行覆盖 method、完整 URI、已验证管理员名、毫秒时间戳、随机 nonce、请求体 SHA256 和 If-Match。请求有效时间为 60 秒，nonce 不允许重放。写操作在 Gateway 内串行执行，并使用 ETag/If-Match 拒绝过期配置；浏览器直接提供的身份和凭据不会被 Console 转发。旧 `/__gw/admin` 入口重定向到 `internalAdmin.consoleUrl`，旧公开管理 API 关闭。

租户 web profile 注册 `baoluo-deployment-bundle@1.0.0`，由 bundle 显式声明固定版本的商品套图、得物和罗盘插件依赖；初始化保留已有 profile 的字段、用户 patch 和自定义 bundle。该依赖 bundle 与 Gateway 的业务 overlay 一起发布。

运行验证：`npm test`、`npm run typecheck`、`npm run build`、`node --test tests/runner-built.test.mjs`。测试覆盖原有管理行为及服务认证、伪造身份、重放、并发修改、日志路径、启动错误、套接字断连和构建后的进程清理。

`scripts/export-runtime.mjs` 是构建工具：以 DSH 构建目录、输出目录和 Baoluo bundle tarball 为参数，从经过完整构建并通过客户端字节摘要校验的 DSH checkout 打包安装产物，输出 tarball 摘要、构建记录、固定版本与独立安装锁文件。Web 前端与业务插件必须来自同一构建；脚本显式打包 `apps/web`，并校验安装锁文件中的前端来源为本地 tarball。它可在构建时使用 DSH 工具，运行 Gateway 与租户时不引用该 checkout。安装完成后需验证已安装的 CLI/profile、本项目 overlay 和浏览器业务入口渲染；发布时一起保存 `provenance.json`、`package-lock.json` 与构建源码的 Git 提交。

当前租户仍共用 Windows 账号，未增加操作系统账号隔离。上线与回滚只替换程序、启动入口和部署配置，不能恢复旧业务数据覆盖新的用户、设置或租户会话。

## 商品模板统计

签名管理接口 `GET /internal/admin/v1/product-template-usage` 汇总注册租户的 `<tenantRoot>/<登录名>/storages/product_template_usage.json`，可通过 `?tenant=<登录名>` 查询单个注册租户。租户身份取自 Gateway 登录名及目录，不以 Workbench `workspaceId` 区分 Baoluo 租户；同一租户、同一模板的多个 workspace 计数相加。读取不启动后端，不改写文件，离线租户也参与统计。

接口读取 DSH 商品套图使用计数的版本 1 JSON，返回累计次数、首次／最近使用时间、使用租户数及明细。当前模板目录的零次使用模板也返回；已下架模板的历史次数保留。每个租户的文件不存在、读取失败和格式不符分别标注，无法读取的文件不以零次使用代替。模板目录不可用时返回明确提示和已有计数，不断言模板是否下架。

`harness.productTemplatesDir` 可指定当前商品套图模板目录，默认是 `harness.repoRoot` 下的 `node_modules/@deepseek-ai/dsh-product-pipeline/templates`。使用自定义模板目录的部署须将此配置与商品套图服务的 `templatesDir` 对齐。该接口读取标准 JSON 存储位置；自定义存储后端或不同路径不在汇总范围。上线前同时发布带计数的 DSH 包、Gateway 统计接口、Console 转发及前端；已有使用量不回填。

私有服务凭据、账号、会话、审计和生成配置均不提交 Git。独立发布产物保存代码提交、依赖锁文件及文件摘要；业务数据目录与 release 程序分开维护。

## 源码来源（导入说明）

本目录源码导入自服务机 release `D:\hyk_sort\releases\baoluo-gateway-20261011-template-creator-b4b5210`（2026-10-13）。

导入时排除：`node_modules/`、`dist/`（构建产物）、`release.json` / `creator-release.json` / `*verification.json`（部署记录）、`catalog/*.before-*` 备份、`run-gateway.cmd`（含设备序列号与生产路径）、真实 `gateway.config.yaml`（以脱敏的 `gateway.config.example.yaml` 代替，使用时复制为 `gateway.config.yaml`）。
`tsconfig.json`、`vitest.config.ts`、`.gitignore` 及大部分 `tests/` 来自实验室快照 993040d4（release 中缺失）。
