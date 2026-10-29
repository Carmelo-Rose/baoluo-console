# 回滚说明

回滚恢复程序、部署配置和启动入口，不恢复旧 `users.yaml`、管理状态、审计、租户目录或数据库覆盖上线后的新数据。先记录当前版本和当前状态。

> 上线前备份目录 `D:\hyk_sort\backups\baoluo-control-20260930` 已于 2026-10-05 删除（见 `versions.json` 的 `backup_removed`），其中的 `gateway.tgz`、`config-state.tgz` 等压缩包不再存在。下面的第 2、3 步已改为从现有来源取回，其余步骤不依赖该备份。

优先只回滚 Gateway，保留独立 Console 的登录和项目运维能力：

1. 在统一管理台的项目页停止 `Baoluo Gateway`，确认 9090、9091 和 Gateway 所拥有的租户进程已结束。记录停止操作结果，保留当前配置副本。
2. 从服务机 `D:\hyk_sort\apps\deepseek-harness` 检出的 `baoluo-production-baseline-20260930` 分支（上线前的 DSH 生产源码基线，含生产未提交差异）取回 `gateway/` 程序目录；原 `gateway.tgz` 已随备份删除。这是程序恢复；不把源码目录中的旧账号或状态文件复制到 `dsh-lan`。
3. 上线前的 `gateway.config.yaml` 已随 `config-state.tgz` 删除，不再有副本；在当前 `dsh-lan\config\gateway.config.yaml` 上手工去掉本次部署新增的部分，只调整这份部署配置。保留实际业务用户、签名密钥、角色状态、生成 overlay、设置、审计和全部租户数据。
4. 从现有租户 `profiles/web/package.json` 的 bundle 列表中仅移除本次部署添加的 `baoluo-deployment-bundle`；保留其余字段、自定义 bundle、依赖及用户 patch。这是启动配置回滚，不恢复旧 Session 或 Workspace。
5. 将 Console 的 Gateway 项目启动定义改为旧源码目录及 `D:\hyk_sort\dsh-lan\scripts\run-gateway.cmd`，仍由 ConsoleAgent 启动。保持两个旧 Gateway 计划任务禁用，避免重复服务。
6. 启动并验证业务登录、角色功能和真实租户。旧程序没有正式管理 API，统一管理台的 Baoluo 页会显示管理接口不可用；项目运维仍可用，旧 Gateway 的管理页按原业务管理员权限使用。

若 Console 本身也需回滚，先停止 `ConsoleControlPlane` 及其 8090 进程。旧程序目录 `D:\hyk_sort\apps\console` 已于 2026-10-05 删除（其中的 `data`、`logs` 原本是指向 `D:\hyk_sort\prod-data\platform\console\database` 和 `...\logs` 的目录联接，运行数据没有受影响），所以要先从 Console 仓库（`D:/workspace/claude/code/Console`）的历史取回上线前的程序：提交 `34f0ba5`（`chore: capture deployed Console and ConsoleAgent baseline`，即 Baoluo 统一管理之前已部署的基线）。把它导出到一个新的 release 目录，按其 `requirements.txt` 安装依赖，将计划任务动作和工作目录指向这个新目录，沿用当前 `config.yaml` 里的数据库路径，并使配置的账号与 Gateway 配置路径指向当前 `dsh-lan\config`。清除 `console_session` 中的管理会话，避免把新旧认证方式的 Cookie 混用；保留 `console_admin`、`operations`、导入标记、登录记录及新增运维历史。恢复旧 Console 后使用旧认证方式重新登录。不要还原上线前的数据库覆盖当前 SQLite。

重新向前切换时使用保存的独立 release 程序和当前业务数据。Gateway 会保留用户 profile 层并重新注册部署 bundle。确认 ConsoleAgent 接管服务，Gateway 接管租户，只有一个 9090 服务实例及一个回环 9091 接口。3080 开发环境不参与回滚。

### 回退 Issue #24 部署

若 Issue #24 的运行包出现问题，通过 ConsoleAgent 停止 `dsh-gateway`，把 Console 项目 `cwd` 恢复为 `D:/hyk_sort/releases/baoluo-gateway-20261007-management-sync`，并将 `D:\hyk_sort\dsh-lan\config\gateway.config.yaml` 中 `harness.repoRoot` 恢复为 `D:/hyk_sort/releases/baoluo-dsh-runtime-20261008-dev5f030fd31-b`，再由 ConsoleAgent 启动 Gateway。不要恢复或覆盖 `dsh-lan` 下的用户、会话、角色、审计、生成配置或租户数据。
