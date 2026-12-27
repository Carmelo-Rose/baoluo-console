# BC 产品交付核对器

`product_delivery_check.py` 是只读交付核对脚本。它不会构建、修改、重启、发布或调用部署 API。输出为带 `PASS`、`FAIL`、`UNKNOWN` 分项的 JSON。只有明确提供的路径、文件和 HTTP 接口会被验证。`UNKNOWN` 不代表通过。

## 检查范围

- 核对检出目录 HEAD 与完整预期 SHA，可选通过配置的 Git remote 查询精确 ref。若工作树有任何未提交/未跟踪变更则失败。
- 核实 React 源码包含模型、用量和存储页面实现，并在 React 构建文件中寻找页面锚点文本。锚点存在只证明静态产物含有相应 UI 文字，不证明交互行为正确。
- 检查 Console `web/index.html` 指向 `/static/react/`，`web/arco/` 不存在，且 `release-viewer/index.html` 存在。
- 给 `--build-root` 与 `--target-root` 时，逐个比较构建目录与目标目录 `react/` 文件集合和 SHA-256。会报告缺文件、额外文件和不同哈希，可发现陈旧资源。
- 可对独立目录的 `gateway/dist/bin.js`、Console Python 源文件、启动包装和配置文件提供明确文件配对。只记录源、目标路径、文件大小和 SHA-256，不读出配置内容，不列凭据。
- 可选 HTTP 核验 `/`、旧 Vue 的 `/vue` 与 `/static/arco/`、release-viewer 页面和传入的 API 路径。`HTTP Vue absent` 仅在两个旧路径均返回 404 或 410 时通过。API 的 404、410、连接失败会失败。401 和 403 表示路由存在，但不代表登录或业务调用成功。`--http-asset` 比较真实响应体和本地构建文件 SHA-256，能抓出磁盘已更新、实际 HTTP 仍回旧资源的情况。通过新旧进程路由差异的 API path 或 `--http-expect` 非敏感标记，可以发现首页更新但 Python 进程仍运行旧代码的情况。

## 用法

```powershell
python tools/release/product_delivery_check.py `
  --repo D:\build `
  --expected-sha <完整提交 SHA> `
  --remote origin --remote-ref refs/heads/main `
  --build-root D:\build\console\web\react `
  --target-root D:\deploy\console\web `
  --base-url http://127.0.0.1:8090 `
  --api-path /api/baoluo/storage `
  --http-asset /static/react/assets/index-<hash>.js=D:\build\console\web\react\assets\index-<hash>.js `
  --artifact "gateway=D:\build\gateway\dist\bin.js=>D:\apps\tenant-gateway\dist\bin.js" `
  --artifact "console-main=D:\build\console\app\main.py=>D:\apps\console\app\main.py" `
  --manifest D:\handoff\bc-delivery-evidence.json
```

路径与 API 路由请按待核对部署目录实际填写。必须提供完整提交。正式交付只对照 origin 的 refs/heads/main。可重复 `--artifact`、`--api-path`、`--http-asset` 和 `--http-expect`。版本 marker 必须是非敏感短文本。不要把密码或令牌放入参数。remote 名称和 ref 不会把 remote URL 打入报告。

## Handoff JSON schema v1

- `schema` 固定为 `product-delivery-evidence/v1`。
- `source` 有 `head` 和 `expected`。
- `checks` 是 `{name,status,detail}` 项，`status` 是 `PASS`、`FAIL` 或 `UNKNOWN`。
- `artifacts` 包含 React 每个构建/目标文件的相对名、双方路径、SHA-256 与源文件大小，也包含 `--artifact` 指定的部署文件配对。记录只包含路径、元数据和哈希，不含文件内容。
- `summary` 给出三种状态的项目数。

暂存阶段使用 --phase staged，传入独立的候选目录，不指定 --base-url。正式服务启动后在实际部署机重新生成 --phase running 证据。两份报告不可互换。进程启动时计算 Console 应用目录中 Python 与 mjs 文件的规范化摘要。首页 X-Console-Build 仍是旧值、静态入口或 JS 字节不符、体验策略路由 404 时均报错。网关实际监听进程、策略目录、租户和应用启动时间由 DSH 联合发布流程另行核实。

退出码 0 表示本阶段所列项通过，1 表示失败，2 表示缺失证据。未登录收到鉴权响应只证明接口可达。仍需用隔离账号按真实权限确认保存、冲突和生效情况。
