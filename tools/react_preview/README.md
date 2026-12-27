# 本机 React 预览 API

此服务仅监听 `127.0.0.1`，默认端口为 `18191`。它提供隔离的内存模拟接口。允许的预览改动只更新当前进程状态，重启即恢复初始样本。不会读取用户数据或生产数据，不连接网关、生产数据库、模型供应商、费用接口或真实主机，也不会启停真实服务。

## 启动

在仓库根目录开启第一个 PowerShell 窗口并执行以下命令。

```powershell
python tools/react_preview/server.py
```

可选本机端口通过 `--port` 指定，例如 `python tools/react_preview/server.py --port 18192`。服务仍只绑定 `127.0.0.1`。

在第二个 PowerShell 窗口从仓库根目录启动 React 开发预览。

```powershell
Set-Location frontend-react
npm run dev
```

浏览器打开 `http://127.0.0.1:5186`。默认端口下，Vite 会将 `/api`、`/ws`、`/static` 转发到 `http://127.0.0.1:18191`，其中 `/ws` 使用 WebSocket 代理。

如果 API 使用自定义端口，先设置 Vite 代理目标再启动前端。

```powershell
$env:BAOLUO_API = 'http://127.0.0.1:18192'
npm run dev
```

需要 Python 3 和 `fastapi`、`uvicorn`、`websockets`。服务无需登录，`GET /api/auth/me` 返回 `username`、`visibleMenus: null` 和 `preview: true`。界面应展示本机模拟预览标识。

## 验证

本轮未启动服务，也未执行 smoke、浏览器检查、测试或构建。预览 API 和页面交互尚未运行验证。

## 范围

- 成员、角色继承、功能开关、配额、租户状态、项目启停、项目日志、租户日志 SSE、操作记录、设置、模型路由和模型选择均有模拟数据。
- 使用情况和采集策略由内存合成 fixture 返回，`/api/experience`、`/api/experience/policy`、保存策略与脱敏流程路径均不访问本机数据库或用户文件。
- 模型管理使用 v2 对话模型策略样本，包含周 Credits 限额和思考策略。用量及 Credits 费率都是模拟值，不代表任何供应商账单或实际价格。模型发布会明确拒绝，凭据不会保存，测试页不向外发送请求。
- 统一存储界面从内存样本读取 `previews`、`previewCache` 和其他面板数据。保存配置和普通操作只改变进程内样本并返回 `preview` 状态。`migration.*` 操作返回 409 并提示预览禁用，不执行迁移。
- 模型密钥和登录链接不生成、不保存。未实现的接口返回 404 或 501，真实外部操作不会执行。公告、反馈等附属页面只提供空状态或有限样本。
- API 返回 `X-Preview-Mode: isolated-memory`。WebSocket 保持连接并发送初始快照，操作后的状态通过重新读取获取。
- 仅允许回环客户端和本机来源，服务不开放跨域访问。不要将代理暴露给局域网或公网。
