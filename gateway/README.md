# Baoluo Gateway

## 千问 Token Plan 思考强度

租户选「允许滑动自选」，默认档位和允许档位均留空时，客户端跟随所选模型，未选强度的请求由服务商决定。指定允许档位会与模型的可选值取交集。例如只允许 low、medium、high、xhigh 时，DeepSeek 的 max 会被过滤。xhigh 与 max 是两个独立的选项。

发布包使用 `bundle/product-pipeline.cordis.yml` 的 OpenAI Chat Completions 配置。下表只列独立强度，省略兼容别名。依据 [Token Plan FAQ](https://help.aliyun.com/zh/model-studio/token-plan-faq)、[推理力度参数表](https://help.aliyun.com/zh/model-studio/qwen-api-via-openai-chat-completions) 和 [思考模式说明](https://help.aliyun.com/zh/model-studio/deep-thinking)。

| 模型 | 可选 reasoning_effort |
| --- | --- |
| Qwen4 Max | low、high、xhigh |
| Qwen3.8 Max、Qwen3.8 Flash、Qwen3.6 Flash | low、medium、xhigh |
| DeepSeek V4.1 Flash（含 1017、1214）、V4 Pro 0813、V4 Flash 0731、GLM 5.4、GLM 5.3 | low、high、max |
| DeepSeek V4 Pro、GLM 5.2 | high、max |
| Qwen3.7 Plus、Qwen3.7 Max | 保留模型默认，文档未明确列出离散档位 |

V4.1 Flash 两个日期版本沿用系列参数。Qwen3.7 支持思考预算，`reasoningEfforts: false` 只隐藏强度选择，不发送关闭思考的指令。保留 OpenAI 请求格式，避免未选档位时发送 `enable_thinking: false`。新增模型时同步更新发布配置和 `tests/plan-reasoning.spec.ts`。验收时使用该发布配置启动隔离租户，检查选择器、切换模型后的档位、管理员限制和实际出站请求。

## Windows 构建发布包

`scripts/pack-deployment-bundle.mjs` 使用 GNU tar 和 gzip 固定归档顺序、时间与权限。在 Windows 上，打包脚本先用 `git --exec-path` 定位 Git for Windows 随附的两项工具。未找到完整工具对时，使用 PATH 里的 GNU 工具。系统自带的 tar 可以读取输入包，无法完成要求固定排序的输出。脚本不修改系统 PATH。

## Windows 后台启动与计划停机

让 ConsoleAgent 从网关安装目录后台执行 `run-gateway.cmd`。在计划发布或重启前，使用相同的 Node、运行环境和明确指定的 `DSH_GATEWAY_DATA` 运行 `node dist/bin.js stop`。可将 [stop-gateway.cmd](stop-gateway.cmd) 配为该项目的停止命令，参数为该数据目录的绝对路径。该操作仅请求当前实例停止，不拉起新实例。等待原进程退出、监听端口释放后再切换。停止失败时检查日志，不要直接删除锁或批量清除租户记录。

Windows x64 版本在租户根目录旁持有独占文件句柄，正常退出和进程终止都会由系统释放。空的 `.<租户根目录名>-gateway-owner.guard` 文件可常驻。新网关核实原实例已退出且根目录身份一致后，归档旧的第二版所有权记录。每次启动租户会先记录 Windows Job 的绑定。恢复时优先使用原有观察进程的退出证明。若观察进程也被强制终止，替代网关还需确认同机同代记录、原 runner 已不存在、对应的 Job 已空或已销毁，且没有待确认的罗盘投递。核实后记录审计并归档，账号下次访问时启动后台。

首次从旧版本切换前应正常停止旧网关。旧版无版本标记的所有权记录、缺少退出或 Job 绑定证明的租户记录、损坏记录及未确认投递仍需人工核验。不得把旧记录改成新版格式来放行。此机制不提供自动重启，也不保证恢复中断中的业务任务。

## 共享发票台账

在私有 `gateway.config.yaml` 中设置 `finance.root` 为共享台账的绝对目录，目录必须与 `tenants.root` 分离。未设置时隐藏发票功能，所有租户均禁用该工具。配置后，若已有 `member` 普通角色且没有同名角色，管理台会提供可直接分配的 `finance` 角色。它继承 `member` 的配置并启用发票台账。只有有效角色为 `finance` 且角色层明确授予「发票台账」的账号可以使用。已有 `finance` 角色保留原定义，需在功能页授权。

网关仅向已授权的租户进程传入 `DSH_FINANCE_ROOT` 和 `DSH_FINANCE_ACTOR`，并设置 `DSH_FINANCE_ENABLED=1`。其他进程清除继承的台账路径和账号，设置 `DSH_FINANCE_ENABLED=0`。角色或功能授权被撤销时，管理台操作会停止原有财务后端，下次请求按新权限启动。直接编辑配置或用户文件后须重启相关后端或网关。财务账号以账号实例为单位使用 `finance.root/homes` 与 `finance.root/temp` 下的独立目录。部署须包含 `tool-invoice-tracking`。当前运行器只接受普通租户目录，存在 `tenant-deployments.json` 时网关会拒绝启动财务专用后端。

此机制控制产品内的角色授权。现有租户进程共用同一操作系统账号，无法阻止该账号直接读取共享目录。请限制台账目录的文件访问权限；需要抵御同账号进程时须采用独立操作系统身份或隔离的台账服务。

## 统一存储

默认关闭。启用前先核对操作系统权限。租户进程只能读取自己的私有目录、授权的共享来源和策略。若同一 Windows 账号下的不可信进程能读取其他租户文件、管理数据库或密钥，请保持关闭。环境变量过滤无法隔离磁盘访问。

1. 单独准备包含 `@deepseek-ai/dsh-unified-storage` 的 DSH 运行版本，按 DSH 的 `docs/user/unified-storage.zh.md` 设置独立的 `DSH_HOME` 和 `storage-public` 配置。公共实例由部署方单独启动和监管，网关不会自动启动它。为公共实例保留专用的本机端口，避开网关和所有租户后端的端口范围。只让公共实例持有 Redis 凭据。
2. 将 `unifiedStorage.root` 设为服务机本地绝对路径，确保与普通和财务目录隔离。公共实例的 `DSH_UNIFIED_ROOT`、`DSH_UNIFIED_ENV`、`DSH_UNIFIED_PORT` 必须分别匹配网关的目录、环境名和服务端口。两者使用同一份独立管理令牌文件，内容为至少 32 个可打印的非空格 ASCII 字符。只有这两个服务可以读取。网关使用 `tokenFile` 或 `DSH_UNIFIED_TOKEN_FILE`，相对令牌路径和 `tenantPatch` 均以实际配置文件目录为基准。
3. 在 `<root>/<environment>/policy.json` 按不可复用的 `sessionPrincipalId` 指定来源与私有目录。先让 `tenantPrincipals` 为空并开启管理，确认服务和权限后，再将个别账号实例加入列表。正式封印模式将 tenantPatch 设为引号内的 @runtime，网关只接受当前运行包 storage 目录下已封印的同版租户补丁。请先核对自定义存储路由和固定补丁映射，避免覆盖既有路由。更改网关配置后按计划重启网关。
4. 只有入选的普通后端才会加载租户补丁并收到 `DSH_UNIFIED_TENANT_ID`、`DSH_UNIFIED_ROOT`、`DSH_UNIFIED_ENV` 和 `DSH_UNIFIED_PORT`。未入选、缺少实例标识、重建后标识不同的账号以及财务专用后端都保持原方式。DSH 再按部署策略和独立租户凭据授权。迁移、切换和回退须单独执行。切换后须先完成数据回退，勿直接撤补丁或用旧备份覆盖新数据。

Console 管理员通过 `GET /api/baoluo/storage` 读取状态，使用响应的 ETag 作为 `POST /api/baoluo/storage/actions` 的 `If-Match`。配置和额度变更还需 `expectedRevision`，覆盖、清理和迁移切换等操作需 `confirmed: true`。同一次操作重试时复用 UUID 格式的 `requestId`。网关仅接受内部签名请求，按会话身份记录审计，直连本机 `127.0.0.1` 的 `/v1/storage` 与 `/v1/storage/actions`。网关未启用或服务不可用时返回 503，冲突返回 409。响应中的操作记录来自公共服务，网关审计另行保存。

## 周额度与财务目录

每周按上海时间周一零点重置。额度跟随账号实例，切换角色不会重置。网关只读扫描普通目录和由当前账号身份推导出的专用财务目录，不枚举同名历史目录。普通会话库要求 `.gateway-home-owner` 与当前 `sessionPrincipalId` 一致。财务目录沿用现有身份推导方式，旧账号有合规密码校验记录时沿用原有派生路径，重置旧账号密码会改变该路径。

两库均有数据时，先核对文件身份和 DSH 片段标识 `segments.segment_uuid`，确认本周受管模型的片段没有重叠，再合并同一模型的用量。账号归属不足、待删除、路径重定向、库损坏或片段重叠时，该账号从有效估算与总量中剔除，管理接口在 `scanErrors` 标明不可得。租户端隐藏百分比，网关撤销本次无法证实的降级判断。没有实名标记的旧普通库需要先通过正常账号归属流程确认，扫描不会为它补写标记。

`conversation-usage-state.json` 仅供网关汇总。租户进程通过 `DSH_CONVERSATION_USAGE_STATE_FILE` 读取独立的 `conversation-quota/<账号摘要>.json`，只含当前账号的周界、是否超额与降级模型。旧版按登录名保存的汇总首次加载时重新扫描。发布后需重启旧租户进程以切换文件。状态更新周期为一分钟，若独立额度文件写入失败，运行中的后端可能沿用上次结果，管理端会给出告警。

独立财务后端有当前 `sessionPrincipalId` 时才会收到 `DSH_ANALYTICS_POLICY_HOME` 和 `DSH_ANALYTICS_POLICY_PRINCIPAL`。配套 DSH 须核验普通目录归属，只读取采集策略，财务业务会话和数据库仍保留在财务目录。

## 模型管理

模型管理保存六项集中路由草稿和独立密钥。保存草稿不会改变租户：管理员需要明确发布，系统才将路由及凭据快照分配给现有租户和新租户默认版本；已运行的租户后端需要重启后使用新配置。密钥和状态文件应由部署账户保护；现有租户后端共用同一 Windows 账户，不能提供租户之间的操作系统级密钥隔离。

`GET /internal/admin/v1/models` 返回候选模型、路由草稿和配置线索；`PUT /internal/admin/v1/models/credential` 与 `PUT /internal/admin/v1/models/route` 保存草稿，`POST /internal/admin/v1/models/publish-all` 发布已保存的草稿。写入要求已认证的签名请求和最新 ETag。管理台的 `baoluo.model_admin_url` 可以将模型请求转发到独立的 loopback 模型控制服务；批量发布使用 `DSH_MODEL_DEFAULT_RELEASE` 指定已登记的新租户默认版本，并检查该版本是否接受当前网关入口。

`GET /internal/admin/v1/models/selection` 与 `PUT /internal/admin/v1/models/selection` 管理每个租户可自选的对话模型。全局与租户允许列表按提交顺序回退；`models: null` 继承全局列表，移除租户条目即撤销自选权限。非空 `defaultModel` 必须属于租户有效列表；未指定默认时，当前发布默认不在列表内就回退到列表首项。每个条目都校验现有账号、已发布凭据和租户运行版本公布的对话模型能力。写入使用同一管理 ETag 与模型变更锁，原子保存到 `<state>/conversation-model-selection.json` 并记录审计；不发布模型草稿，也不重启正在运行的租户。Supervisor 向所有租户注入绝对路径 `DSH_CONVERSATION_SELECTION_FILE`，缺少此文件时 DSH 保留既有行为。删除账号时同步移除其权限条目，避免同名账号重建后继承旧权限。

版本部署注册表保存在 Gateway 状态目录的 `tenant-deployments.json`。首次升级时须先停止旧版 Gateway 和模型控制服务，再启动新版，避免旧进程在草稿迁移期间修改原配置。若独立草稿不存在，初始化会校验并保留已有旧路由与密钥；已有草稿不会被旧文件覆盖。初始化发现数据损坏、必需凭据缺失或配置冲突时会报错，旧文件和已发布快照不会被删除。每次切换网关入口或版本时，部署流程仍须检查所有已分配版本及新租户默认版本的 CLI 与补丁映射；模型发布预检不代替切换前检查。

管理台测试环境的数据目录默认沿用现有部署路径，可通过 `BAOLUO_TEST_MODELS_DIR` 指定另一个预先创建并限制访问的绝对目录。该环境不使用正式租户的模型草稿或密钥。模型及供应商使用、可用额度和计费以千问平台为准。

独立 Node 服务，公开业务入口默认 9090，正式管理 API 仅绑定 `127.0.0.1:9091/internal/admin/v1`。Baoluo 用户、角色、功能、权益、生成 overlay、登录链接、设置与审计由 Gateway 独占写入。Console 使用独立管理员与专用服务凭据；业务角色不能登录运维管理台。已验证的租户身份通过 `GET /__gw/whoami` 返回，其中 `role` 是服务端按用户表与 `harness.defaultRole` 算出的业务角色，`console` 仍表示管理台入口资格；无需登录的 `GET /__gw/status` 只标记此 Gateway 部署，不返回身份，也不授予访问权限。

## 账号后端冷启动

登录成功后的跳转、刷新，以及重新打开页面，如果该账号的后端还没就绪，网关立刻返回等待页，而不是空白挂起。等待页正中是 Baoluo 字样和三个跳动圆点（SpinKit three-bounce，MIT，许可声明写在页面里）。页面加载后只请求一次 `POST /__gw/prepare`。成功后浏览器跳回原来的路径、查询参数和片段，下一次请求由已就绪的后端应答。后端本来就在运行时，文档请求直接代理，不插入等待页。

`POST /__gw/prepare` 只认当前会话账号，内部调用 `Supervisor.ensureReady`。同一账号多个标签页的并发请求共享这一次启动，不会再排队重试。查询参数或正文里的 `user` 如果不是当前账号，返回 403，并且不会启动或查询那个账号，也不会顺带启动当前账号。未登录或会话过期返回 401。后端池已满且没有可回收的空闲后端时返回 503，并带 `Retry-After: 30`。启动失败，或超过既有的 `backends.startupTimeoutSeconds`，返回 502。这三种结果都会停掉动画：失败和繁忙可以重试或重新登录，登录过期只去登录页，不会自动重新提交登录表单。不显示百分比。

不新增配置项，也不改变空闲回收和启动超时。以后发布到服务机时，替换网关程序并重启网关进程即可；新路由是 `POST /__gw/prepare`，`gateway.config.yaml` 不用改。

`features.yaml` 的 `kind` 支持 `chip`、`tool` 与 `service`，分别对应输入框入口、agent 工具和后台服务功能；部署中不再受此功能开关管理的共享基础行列在 `unmanagedRows`。

`unifiedStorage.previewOnly: true` 只为当前已配置的账号启用公共商品目录预览。配置须使用 `tenantPatch: '@runtime'`，由封印运行时提供 `storage/unified-storage-preview.patch.yml`。`tenantPrincipals` 填写 `preview-` 加 64 位小写十六进制账户范围值，也就是 `preview-` 加 Gateway 的 `productScope(account)`。Gateway 会按当前账号的商品套图 feature 解析结果决定是否挂载预览补丁；未解析、未授权、账号不存在或财务账号都会关闭接入。此模式不变更账号、任务、会话和权限标识，也不会回退到完整存储补丁。省略或设为 `false` 时沿用原有 sessionPrincipalId 选择方式。

功能清单包含口播去停顿的 `script-cut` 和 `ui-script-cut`。发布前须核对网关使用的 DSH 组合，以及所有已分配版本和新租户默认版本，都包含该清单所需的行；旧版 DSH 可能不包含这些插件。仓库测试样本对应现网 `devddc51111dd3` runtime，不能代替对其他版本的检查。

安装与构建：`npm ci`、`npm run build`；启动：`node dist/bin.js serve`。设置 `DSH_GATEWAY_DATA` 后，配置、用户和签名密钥读取 `<data>/config`，管理状态读取 `<data>/state`，租户数据原地使用 `<data>/tenants`。必须事先生成至少 32 字符的 `internalAdmin.credentialFile`；Console 与 Gateway 读取同一专用凭据，浏览器只持有 HttpOnly 管理会话。

`harness.repoRoot` 指向独立 DSH 安装目录，`harness.cli` 默认为 `node_modules/@deepseek-ai/dsh/lib/bin.js`。租户以固定版本安装产物启动 `dsh web` profile，传入本项目维护的 `bundle/product-pipeline.cordis.yml`、`bundle/product-compliance.cordis.yml`、`tenant.cordis.patch.yml` 和角色 overlay。商品违禁检测单独通过商品违禁检测 feature 开关；来源目录、DeepSeek endpoint/model/key 引用可由 `PRODUCT_COMPLIANCE_*` 环境变量覆盖，DeepSeek 检测关闭思考以保留正文输出额度；浏览器使用公司以太网 DNS `192.168.1.1`（可用逗号分隔的 `PRODUCT_COMPLIANCE_DNS_SERVERS` 覆盖），解析结果仍须为公网地址。浏览器配置保存在每个租户的 `DSH_HOME` 下。Gateway 无 DSH 工作区模块依赖；运行时不使用 tsx 或 DSH 源码路径。`dist/tenant-runner.js` 使用 IPC 监视 Gateway，Gateway 意外退出时结束其 DSH 子进程树。

Image2 内置普通成员和共享策略恢复 GPT Image 2.5 标准档，分别为每天 40 和 100 张。管理员可用支持透明底图的 GPT Image 2.5 Sunburst。Gateway 启动时会迁移管理台保存的 GPT Image 2 和 GPT Image 2.6 Flare 授权及额度。GPT Image 2 的标准档与参考图迁到 GPT Image 2.5，4K 迁到 GPT Image 2.5 Sunburst。若一份 GPT Image 2 额度同时覆盖标准和 4K，额度迁至 4K 对应的 Sunburst，避免生成两份预算。Flare 迁到 GPT Image 2.6 Sunburst。目标已有明确额度时沿用它。已迁成 2.6 系列的自定义权限可在管理台根据原配置恢复。手写角色补丁由部署方更新。

管理台「系统设置 → 模型供应商」支持 OpenAI 兼容的 Chat Completions 与 Responses 地址。供应商及密钥保存在 Gateway 状态目录的 `model-providers.yaml`（POSIX 上以 0600 权限创建，Windows 沿用状态目录的访问控制）；管理接口只返回 `hasKey`。Gateway 在成员后端启动时合并该成员现有模型路由，为 DSH 适配器生成补丁，并将密钥同步到该成员的 DSH 凭据文件，保留原有引用与记录。新增、编辑、删除或换密钥后，新启动的后端立即使用新配置；已在线的成员须重启后端。使用管理台供应商时，成员自行修改其他模型路由后也需重启后端以重新合并。模型选择权限沿用现有策略，成员原有模型设置文件不被改写。配置过程不会探测供应商接口或发起模型请求。

管理请求使用 Bearer 服务凭据以及 HMAC-SHA256 签名。签名按行覆盖 method、完整 URI、已验证管理员名、毫秒时间戳、随机 nonce、请求体 SHA256 和 If-Match。请求有效时间为 60 秒，nonce 不允许重放。写操作在 Gateway 内串行执行，并使用 ETag/If-Match 拒绝过期配置；浏览器直接提供的身份和凭据不会被 Console 转发。旧 `/__gw/admin` 入口重定向到 `internalAdmin.consoleUrl`，旧公开管理 API 关闭。

租户 web profile 注册 `baoluo-deployment-bundle@1.0.0`，由 bundle 显式声明固定版本的商品套图、得物和罗盘插件依赖；初始化保留已有 profile 的字段、用户 patch 和自定义 bundle。该依赖 bundle 与 Gateway 的业务 overlay 一起发布。

运行验证：`npm test`、`npm run typecheck`、`npm run build`、`node --test tests/runner-built.test.mjs`。测试覆盖原有管理行为及服务认证、伪造身份、重放、并发修改、日志路径、启动错误、套接字断连和构建后的进程清理。

`scripts/export-runtime.mjs` 是构建工具：以 DSH 构建目录、输出目录和 Baoluo bundle tarball 为参数，从经过完整构建并通过客户端字节摘要校验的 DSH checkout 打包安装产物，输出 tarball 摘要、构建记录、固定版本与独立安装锁文件。Web 前端与业务插件必须来自同一构建；脚本显式打包 `apps/web`，并校验安装锁文件中的前端来源为本地 tarball。它可在构建时使用 DSH 工具，运行 Gateway 与租户时不引用该 checkout。安装完成后需验证已安装的 CLI/profile、本项目 overlay 和浏览器业务入口渲染；发布时一起保存 `provenance.json`、`package-lock.json` 与构建源码的 Git 提交。

当前租户仍共用 Windows 账号，未增加操作系统账号隔离。上线与回滚只替换程序、启动入口和部署配置，不能恢复旧业务数据覆盖新的用户、设置或租户会话。

## 视频复刻待办

视频复刻演示随当前登录账号的权限显示。网关同时检查视频生成功能已启用、
服务已配置，以及该账号当前具有视频复刻提交权限。仅有操作员权限不会显示演示。
`/__gw/release-features` 在满足条件时返回 `video-remake`。演示视频和封面经网关
代理时使用相同判断，支持 GET、HEAD 和 Range。权限不可读取、会话失效或权限撤销时
拒绝访问。受保护媒体使用 `private, no-store`，避免切换账号后复用缓存。

启用示例配置中的 videoRemake，并使用包含 @deepseek-ai/dsh-video-remake 的配套 DSH 运行时。submitterRoles 按用户当前有效角色授权，submitters 可额外指定登录名；角色变更后，提交接口立即按新角色判断，已运行的租户后端须重启后显示新角色的入口。旧账号无需更换登录标识。operators 填写负责人登录名；Jalen 工作区投递仍须填写负责人的 sessionPrincipalId。提交账号只能写入自己的任务。负责人登录后打开 /video-remake/inbox，核对材料、领取任务、下载素材并复制任务说明，再到本机 Codex 手动启动。

支持修订的 Jalen 新工单提交后，可由原提交人在开工前编辑模式、补充要求及素材。变更沿用工单编号，原素材可以继续引用。Gateway 先暂存新文件，再一次性保存完整版本并同步两边会话。管理员按当前已同步到共享盘的版本开工。开工后各版本保持只读。未启用修订的旧单沿用原流程。

下次登记任务时，网关会清理该提交账号超过 24 小时未更新的上传草稿和已上传的草稿素材。正在上传或等待原会话确认的任务保留供重试。

指定负责人可以在每日工作台拒接尚未开始交付的任务。网关记录拒接后停止该任务的待办提醒，并重试同步到负责人和提交者的会话，直到两端确认。提交者会看到「已拒接」。拒接保留任务素材。

提交者可在任务待领取且尚未开工时撤回，使用 `POST /api/video-remake/jobs/:jobId/cancel`，请求体可省略；有修订号的工单可传 `{ "revision": 2 }` 以拒绝过期撤回。普通任务取消和返修撤回均记录为 `stage: "cancelled"`。领取和取消由 Gateway 对同一工单串行执行；领取先成功时取消返回 409，取消先成功时旧工作台领取请求返回 `{ "id": "…", "stage": "cancelled" }`。取消状态先持久化并返回 `{ "id": "…", "stage": "cancelled" }`，两端回调由 outbox 重试。

已确认交付的新版本带正整数 `deliveryVersion`，首版从 1 开始。仅最新且拥有持久化版本号、原负责人工作区仍可用的已交付工单可申请返修；旧的无版本工单和没有工作区的旧 inbox 工单不开放返修。提交者在原账号、原租户 Session 中调用 `POST /api/video-remake/jobs/:baseJobId/repair`，发送 `{ "jobId": "<新 UUID>", "deliveryVersion": 1, "feedback": "修改点" }`。`jobId` 每轮都必须新建；Gateway 从私有存储复制原工单的原始上传，并把最近成片追加为工作清单 `files` 的最后一个 `source` 项，manifest 用 `purpose: "previous-delivery"` 和 `previousDelivery` 字段标识。返修自动提交，不再上传或单独提交，成功回 `{ "id": "<新 UUID>", "stage": "pending" }`；使用相同 jobId 和原请求重试时返回 Gateway 当前实际阶段。任务沿用提交账号和负责人工作区，在当前日期建立新的负责人工作 Session。每个返修轮次和原工单共用同一 `rootJobId`；同一根任务同时最多一轮未结束返修。只有交付成功后才可再返修，拒接、取消或同步失败不会替换最近成片。返修成片必须另存文件名，不能覆盖它所基于的上一版。

待返修阶段可补充修改点：`POST /api/video-remake/jobs/:repairJobId/feedback` 请求 `{ "revision": 1, "feedback": "完整的新修改点" }` 中的 revision 是当前版本；成功会递增并返回 `{ "id": "…", "stage": "pending", "revision": 2 }`。重复提交同一版本、同一文本幂等；开工后返回 409。反馈去首尾空白后须为 1 至 2000 字，拒绝控制字符。各租户和负责人回调都携带 `{ "rootJobId", "baseJobId", "baseVersion", "feedback" }` 形式的 `repair` 对象；负责人回复按发送时的反馈版本保存快照，重试时不会因后续修改点变化而改变。

指定负责人可以在任务已进入工作台且尚未拒接时回复提交者。`POST /api/video-remake/jobs/:jobId/reply` 接受 `{ "message": "..." }`，正文去掉首尾空白后为 1 到 2000 字。回复不改变任务阶段。网关先保存回复，再同步到负责人和提交者的会话；同一条回复失败重试时沿用已保存的内容。

负责人读取 `GET /api/video-remake/jobs/:jobId` 的任务详情时，响应会在租户配置了显示名的情况下包含 `tenantDisplayName`，供工作台显示。`deliveryPrepared` 表示该任务的交付记录有效且对应成片存在；它不会触发交付。

提交者可在原会话内观看成片。预览接口只读取该提交账号名下已交付任务的成片，支持按字节范围读取以便拖动进度。网关无法访问交付文件时，提交者仍可从交付卡复制路径。

`GET /api/video-remake/deliveries` 返回该账号同一 `rootJobId` 下最新的未读交付：`{ "jobs": [{ "jobId": "…", "sessionId": "…", "seq": 42 }] }`，缺少会话序号时 `seq` 为 `null`。提交者展示成片后调用 `POST /api/video-remake/jobs/:jobId/seen` 标记已读，响应为 204；标记操作幂等。新一版交付确认时，Gateway 在同一事务中将同根旧成片设为已读并登记新版本，失败、拒接和撤回不会清除旧版本通知。

视频复刻接口的错误响应沿用 `{ "error": "可显示的中文原因" }`。表单错误为 400，上传大小限制为 413，过期版本、已开工、已有活动返修或返修基础成片变化为 409；客户端可直接展示 `error` 并在 409 后刷新任务状态。

stateDir 用于 SQLite 任务记录和已提交的原始素材。将它放在受限目录，避免与面向租户的 deliveryDir 重叠。deliveryDir 是租户和负责人的共享目录。提交与交付需要原会话确认，任务 ID 用于重试去重。替换账号后，旧任务不会投递到新账号。Web 入口按已鉴权账号限制访问；部署仍受单一 Windows 服务账户的文件隔离限制。

Windows 通知接收端用 notificationTokenFile 对应的专用凭据读取 GET /api/video-remake/notifications。响应只有待领取任务的 ID、替换方式和创建时间。每个凭据文件保存一个独立的随机令牌，客户端和 Gateway 都使用受限文件权限，网络访问应走受信任的连接。可选的 deliveryTokenFile 仅允许 deliveryOperator 交付该账号已经领取的任务，且必须与通知凭据不同。

旧待办页可在「终稿文件名」输入 .mp4 文件名后交付。Jalen 日期会话的任务卡无需再输入文件名。本地 Codex 将终稿文件名写入任务的交付记录，点击「交付」会读取记录并检查终稿文件是否存在。重试同一任务沿用已记录的文件名。

### Jalen 接单日会话

启用 videoRemake.jalen 前，先在指定负责人账号的 Baoluo 工作区注册中找到目标 workspaceId，并填写登录名、账号 sessionPrincipalId 和该工作区 ID。Gateway 以服务机本地日期记录首次提交时间。任务接收后绑定具体账号、工作区和日期，后续重试沿用这条记录。旧待办继续走原来的待办页。

workDir 是工作单根目录。预先创建目录并验证 Gateway 服务账号可读写、负责人可从本机读取。不支持硬链接的共享盘需要 Windows 支持在同目录内不覆盖目标地移动文件；其他平台遇到这种共享盘时，任务保持等待并重试。`workClientDir` 是负责人读取同一目录的盘符路径，`deliveryClientDir` 是负责人和租户读取终稿的盘符路径。服务和客户端使用同一盘符路径时可以省略这两项。

支持修订的工单把每版素材、任务清单和交付记录写到 `workDir/<租户目录>/<工单编号>-r<版本号>`。任务提示词和素材目录指向开工锁定的版本，成片按租户归档。未启用修订的工单沿用原路径。共享盘不可用时，Gateway 接收请求并显示「素材准备中」，随后自动重试。Windows 通知和目录打开组件见[复刻工作台 Windows 设置](../tools/video-remake-notifier/README.md)。

负责人使用 Windows 目录入口前，先更新 Gateway，再按上方 Windows 设置给负责人的本机账户注册目录打开组件，随后更新两端的 DSH 运行时。新工单在支持修订的 Gateway 和 DSH 配套运行后启用编辑。

租户任务交付成功后，Gateway 在后台清理工作目录中属于该任务且与原始上传一致的素材，保留任务清单、交付记录和成片。清理失败会记录警告并自动重试；文件被修改时保留该文件，需管理员核对。原始上传副本保留在 Gateway 私有存储中。

## 商品模板统计

签名管理接口 `GET /internal/admin/v1/product-template-usage` 汇总注册租户的 `<tenantRoot>/<登录名>/storages/product_template_usage.json`，可通过 `?tenant=<登录名>` 查询单个注册租户。租户身份取自 Gateway 登录名及目录，不以 Workbench `workspaceId` 区分 Baoluo 租户；同一租户、同一模板的多个 workspace 计数相加。读取不启动后端，不改写文件，离线租户也参与统计。

接口读取 DSH 商品套图使用计数的版本 1 JSON，返回累计次数、首次／最近使用时间、使用租户数及明细。当前模板目录的零次使用模板也返回；已下架模板的历史次数保留。每个租户的文件不存在、读取失败和格式不符分别标注，无法读取的文件不以零次使用代替。模板目录不可用时返回明确提示和已有计数，不断言模板是否下架。

`harness.productTemplatesDir` 可指定当前商品套图模板目录，默认是 `harness.repoRoot` 下的 `node_modules/@deepseek-ai/dsh-product-pipeline/templates`。使用自定义模板目录的部署须将此配置与商品套图服务的 `templatesDir` 对齐。该接口读取标准 JSON 存储位置；自定义存储后端或不同路径不在汇总范围。上线前同时发布带计数的 DSH 包、Gateway 统计接口、Console 转发及前端；已有使用量不回填。

## 反馈与评价

租户的好评／差评、反馈分类、备注和 `/feedback` 会话反馈只留在本机。`tenant.cordis.patch.yml` 关闭 DSH base 默认的 `session-telemetry-otel`（否则用户提交反馈时，整段会话会发往上游 `dsh-otel-collector.deepseeksvc.com`），并挂载 `@deepseek-ai/dsh-experimental-feedback-ledger`。该插件把每条反馈连同被评价那一轮的提问、回答、模型和工具名写入 `<tenantRoot>/<登录名>/storages/feedback_ledger.jsonl`，首次启动时导入已有会话中的历史反馈。

签名管理接口均只读台账，不启动后端：

| 接口 | 作用 |
|---|---|
| `GET /internal/admin/v1/feedback` | 按 `tenant`、`kind`(message／session)、`rating`、`category`(`none` 表示未分类)、`status`、`tag`、`model`、`from`／`to`(毫秒)、`q` 筛选，按最近更新倒序分页(`offset`、`limit` ≤ 200)；提问和回答截为预览。同时返回全部匹配项的统计(好评率、按处理状态／分类／租户／模型／北京时间日期)、各租户读取状态和标签、模型词表。 |
| `GET /internal/admin/v1/feedback/item?key=<登录名>/<台账 id>` | 单条反馈的完整问答。 |
| `GET /internal/admin/v1/feedback/export` | 与列表相同的筛选条件，返回全部匹配项的完整问答，供管理台导出 JSONL／CSV。 |
| `PUT /internal/admin/v1/feedback/triage` | `{ key, status, tags, remark, expected }` 记录处理状态(new／confirmed／planned／resolved／ignored)、最多 10 个标签和处理说明；`expected` 为读到的 `triage.revision`(首次为 `null`)，不一致返回 409 和最新状态。写入审计 `feedback.triage`。 |

处理状态保存在 `<data>/state/feedback-triage.json`，不计入管理配置的全局 ETag，因此处理反馈不会让其他管理页面需要刷新；并发保护由每条反馈自己的 `revision` 负责。台账中无法解析的行在租户状态的 `invalidLines` 中计数并跳过；文件不存在的租户标为未采集。

私有服务凭据、账号、会话、审计和生成配置均不提交 Git。独立发布产物保存代码提交、依赖锁文件及文件摘要；业务数据目录与 release 程序分开维护。

## 源码来源（导入说明）

本目录源码导入自服务机 release `D:\hyk_sort\releases\baoluo-gateway-20261011-template-creator-b4b5210`（2026-10-13）。

导入时排除：`node_modules/`、`dist/`（构建产物）、`release.json` / `creator-release.json` / `*verification.json`（部署记录）、`catalog/*.before-*` 备份、`run-gateway.cmd`（含设备序列号与生产路径）、真实 `gateway.config.yaml`（以脱敏的 `gateway.config.example.yaml` 代替，使用时复制为 `gateway.config.yaml`）。
`tsconfig.json`、`vitest.config.ts`、`.gitignore` 及大部分 `tests/` 来自实验室快照 993040d4（release 中缺失）。
## 罗盘历史报告补发

定时报告投递逐个尝试配置中的收件人；某个后端不可用或拒绝请求时，Gateway 记录账号和失败情况，继续尝试后面的收件人，并向采集端返回失败以保留批次重试。已经收到的租户按批次去重。

「角色与权限」中的「AI 选品」默认关闭，需按角色开启；使用选品还需要该角色开启「罗盘报告推送」，并在 Gateway 配置 `picks` 线路、在管理台设置收件人。关闭权限后，在线成员重启后端才生效。该权限要求 DSH runtime 的 `@deepseek-ai/dsh-experimental-luopan-report` 同时支持 `requirePicksAccess` 和 `picks-access` 导出；旧版 runtime 无法加载此组合，发布前须将 Gateway 配置和匹配的 DSH runtime 一起构建并验证。

管理台可针对线路中已保存的收件人补发北京时间今天和昨天的冻结批次。管理接口先用 `GET /internal/admin/v1/settings/luopan/<lane>/backfill-preview?user=<登录名>` 查询数量及 fingerprint，再用 `POST /internal/admin/v1/settings/luopan/<lane>/backfill` 和 `{ "user": "登录名", "fingerprint": "预览值" }` 启动任务；通过 `GET /internal/admin/v1/settings/luopan/backfill/<任务ID>` 查看逐批结果。启动时重新查询采集库，若日期、批次或授权配置发生变化则要求重新预览；同成员同线路已有任务运行时返回该任务。仅目标成员接收，操作及最终统计写入审计。

`picks` 线路读取独立的选品库，不支持此历史报告补发；管理台不显示补发操作，预览和启动接口也拒绝该线路。可参考 `gateway.config.example.yaml` 的空收件人示例配置线路，再在管理台选择收件人。

`luopan.dbPath` 应指向采集端的 `compass.db`；未指定时使用 `LUOPAN_DB_PATH`，再回退到 `D:/hyk_sort/apps/luopan/data/compass.db`。Gateway 会把解析后的路径传给租户的 `LUOPAN_DB_PATH`；自定义租户 overlay 必须使用同一个库。变更后重启 Gateway，并按管理台提示重启配置过期的租户后端。任务状态保存在 Gateway 内存，重启后可重新补发：租户按批次去重，已投递的批次不会重复生成报告。失败项不会自动回滚，重新提交可重试。

## 业务登录

管理台或 CLI `link` 生成一次性登录链接时，给尚未设置密码的注册账号设置初始密码 `111111`，以独立随机盐的 scrypt 哈希写入用户表；已有密码保留。管理 API 的每条链接增加 `initialPassword` 字段：本次设置密码时返回初始密码，已有密码时返回 `null`。初始密码不写入审计，管理台复制内容包含账户名、初始密码或保留原密码说明、首页地址和一次性链接。只部署此功能不会批量补齐旧账号密码；需为无密码账号生成链接。

密码登录接受稳定账户名或唯一显示姓名，两种输入签发的 Cookie 都使用稳定账户名，租户目录及权限不变。账户名优先于同文显示名；重复姓名拒绝登录并提示使用账户名，不根据密码选择重名账号。未知姓名及错误密码不签发 Cookie。已登录浏览器可直接打开首页；链接仍为一次性，重发替换旧链接。

## 租户思考档位

管理台「系统设置」的思考档位统一设定所有非管理员租户的 DeepSeek thinking 强度：`off`、`low`、`high`、`max`。签名接口 `PUT /internal/admin/v1/settings/reasoning` 接收 `{ effort }`，`null` 或 `high` 清除设置；`GET /internal/admin/v1/settings` 的 `reasoning` 返回当前档位、来源（`default`/`console`）与可选值。设置存于 `state/console-settings.yaml` 的 `reasoningEffort`，未设置即 DeepSeek 默认 `high`。

Gateway 启动租户后端时，只给 `harness.admin.roles` 以外的租户设置环境变量 `DEEPSEEK_REASONING_EFFORT`；管理员租户及未设置时一律删除该变量，Gateway 自身进程环境中的同名变量不会传给任何租户。DSH 的 `llm-deepseek` 在条目未显式配置 `reasoningEffort` 时以该变量作为连接默认档位，`thinking: disabled` 的连接忽略它。默认档位按请求重新解析，未显式选过档位的会话（新会话与已有会话）都从下一次请求起跟随；租户 profile 或会话中的显式选择保持不变。需要包含此回退的 DSH runtime，旧 runtime 忽略该变量。

档位纳入启动签名：保存后在线的非管理员租户显示「待重启」，重启后端后生效；离线及空闲回收的租户下次启动生效。Gateway 本身无需重启。
### Unconfirmed Luopan deliveries

The gateway records a reservation before forwarding each Luopan delivery. A timeout, connection failure, invalid response, unconfirmed refusal, or gateway interruption leaves it in the sibling directory `.<tenantRoot-name>-luopan-unconfirmed`. A second JSON line records a complete HTTP response when one was received; it does not prove whether an unsuccessful delivery wrote a card. A refusal explicitly marked `x-dsh-luopan-refusal: prewrite-v1` by the compatible report backend, or the webserver's empty `405` with `Allow: GET, HEAD`, releases the reservation. Older backends without that marker remain conservative. While the original backend is still ready, ordinary tenant traffic can continue; the reservation blocks another delivery, eviction, and a replacement backend. Other tenants remain subject to the configured capacity. Historical backfill uses the same reservation.

An administrator can read `GET /__gw/admin/api/luopan/holds` for the reservation and its current version. Independently verify that the recorded runner and its entire backend process tree have exited, and reopen the tenant's durable report data to establish whether the exact batch is present. A PID alone is not proof because PIDs can be reused. Then send same-origin `POST /__gw/admin/api/luopan/holds/recover` with JSON fields `user`, `version`, `treeExited: true`, `batchChecked: true`, `batchState: "present"` or `"absent"`, and substantive `treeEvidence` and `batchEvidence` strings. The action rejects stale versions and a backend still known to this supervisor. It durably records the operator's evidence in the admin audit before archiving the reservation; it does not retry the batch. Afterward, retry the original batch only when appropriate for the verified result. These HTTP endpoints require an authenticated administrator session; the gateway does not itself verify the supplied process or journal evidence. An unreadable reservation directory or an orphaned per-user lock blocks operation and requires manual inspection; do not clear either merely because a timeout elapsed.

With `internalAdmin` enabled, the authenticated Console bridge exposes these exact paths under `/api/baoluo/luopan/holds`; writes also require the current admin revision in `If-Match`. Each runner generation has a persistent record from before spawn until its process tree is confirmed stopped; unexpected exits without a verified receipt remain isolated across Gateway restarts. `GET /__gw/admin/api/luopan/stops` lists unresolved records, including damaged records, with the identity, content version and runner PID when available. After independently verifying that process tree has exited, an administrator can `POST /__gw/admin/api/luopan/stops/recover` with `user`, `id`, `version`, `treeExited: true` and `treeEvidence`. The Console bridge exposes those two exact paths under `/api/baoluo/luopan/stops`. A delivery hold and a stop record require separate verification and recovery. Recovery is audited and never launches a backend. If stop records cannot be persisted, Gateway refuses a requested shutdown and leaves its listeners running.

Each generation's `gateway-backend.log` remains open through process exit and output close, with a bounded wait if a descendant holds the output pipe open. When the runner exits before its success report is received, Gateway waits for the IPC receive queue to drain within the existing stop deadline. A failed or forced stop still requires independent process-tree verification.

After the graceful runner report and runner exit are both observed, Gateway persists that confirmation on the matching stop generation before removing its record. If removal is interrupted, a later login or capacity check can archive that exact confirmed record after writing a durable recovery audit. An active backend, changed generation or record version, pending Luopan delivery, unreadable record, or failed audit prevents automatic recovery. Old records without confirmation still require independent verification. Recovery does not resend a delivery.

On Windows x64, the runner starts an independent observer before joining a fresh kill-on-close Job. The observer pins the runner process handle, verifies its membership and its own exclusion, and acknowledges attachment before DSH starts. A graceful exit requires the runner to be the last active member. After an unexpected or forced exit, the observer waits for the original runner handle to signal, terminates remaining members through that exact Job, and checks that its active count reaches zero. It then records a receipt bound to the original tenant, generation, PID and stop-file digest. A login or capacity request can archive the matching receipt after durable audit and a check for pending deliveries. This receipt does not grant graceful home deletion. An observer failure, a failed query, a changed record or a missing receipt leaves the tenant blocked for inspection. A service-wide owner lock has a separate recovery procedure below.

This is process lifetime management for members of a Windows Job. A process created outside the Job by a system service, including through Windows `Win32_Process.Create`, is outside this evidence. The host and stop-record directories must be trusted. Install the gateway runtime dependencies including `koffi`, and [preflight the Windows CUA provider](docs/tenant-deployments.md) in each DSH installation before switching gateways. Windows Gateway tenants, including administrators, cannot use desktop control on the shared Host. Deploy the Web bundle, v2 provider and native helper together. An installed incompatible provider blocks backend startup. Each active tenant adds one observer process.

To reduce idle-stop incidents, an operator can set `backends.idleTimeoutMinutes` to `0` in the deployed gateway configuration. This keeps idle backends running until another stop condition applies; reaching `backends.maxActive` can still evict an idle backend. Capacity changes require sizing the host for the resulting memory and process load, and neither setting replaces stop-record verification.

One Gateway owns a tenant root at a time using `.gateway-owner.lock` inside its canonical root. A clean shutdown releases it after the pool stops. A crash can leave it in place and block a replacement Gateway; it is never cleared automatically. Before an operator archives a stale owner lock, independently verify the prior Gateway and every backend process tree are no longer running, record the evidence, and inspect the separate delivery and stop records. A PID alone is not sufficient evidence because it can be reused. A malformed or unreadable owner lock requires the same manual verification. Older Gateway versions without this lock must be stopped and verified before using this version.

If the root or owner-record identity changes while Gateway is running, requests fail closed and shutdown may be refused with a log message; Gateway does not automatically stop the known backend trees in that state. Keep the affected paths and records intact and prevent new Gateway starts. An operator must identify and verify the original root and every affected Gateway/backend process tree, restore the original root only after inspecting the paths, and retry a clean shutdown when safe. If restoration is not safe, stop only the verified affected trees under the site's incident procedure and reconcile the preserved owner, delivery and stop records before allowing another start. The identity checks and path-based operations are not atomic against a concurrently modified root or owner record; the deployment requires a trusted host where operators do not move or replace them while the service is running.

If the stop-record directory itself cannot be read, Gateway cannot count protected generations and refuses cold starts and capacity eviction; already-ready tenants continue to serve traffic. Restore access to the original directory and inspect its records before retrying. Do not replace an unreadable directory with an empty one. A damaged individual record remains visible and reserves only its named tenant; its content version and independent process-tree evidence are required for recovery.

Delivery and stop records use the canonical tenant root. When the configured root is an alias and old active records exist beside that alias, startup refuses them for operator verification. Gateway cannot discover arbitrary historical aliases. Before migration, inspect the sibling reservation directories for each path used by any transitional version that wrote delivery or stop records; do the same when release history cannot establish whether such a version ran. A first deployment from a confirmed version without these records needs no historical-path enumeration. Reconcile any old records without losing their evidence before starting the new version. Tenant homes must be real direct subdirectories of the canonical root; linked homes are refused and are not moved automatically.
