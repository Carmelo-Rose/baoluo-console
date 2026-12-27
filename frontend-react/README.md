# Baoluo 管理台 · React 第一版

使用 [Sat Naing 的 Shadcn Admin](https://github.com/satnaing/shadcn-admin/tree/de00d9aecf83d50a2aba9770fdf25c4811b39281) 的布局、组件、主题和样式。保留上游 [MIT 许可](LICENSE)。本项目采用独立的哈希路由、会话管理和业务页面，共用 ../shared/baoluo/ 下的接口、类型、反馈导出和菜单逻辑。

## 本机预览

在仓库根目录开启一个终端运行以下命令。演示服务只监听本机，使用内存数据。重启后会恢复样本。

```powershell
python tools/react_preview/server.py
```

另开一个终端启动前端。开发时使用 Node 24、npm 和 Python 3。依赖说明见 [预览服务](../tools/react_preview/README.md)。

```powershell
cd frontend-react
npm ci
npm run dev
```

打开 [工作台](http://127.0.0.1:5186/#/overview)。默认代理 127.0.0.1:18191 的演示接口，页面标明「本地演示」。它不会调用生产网关，也不会改变真实成员。演示服务不签发真实登录链接，运维写操作在演示模式下禁用。

## 首轮验收

- 从工作台点「成功出图」，在近 7 天的产出视图切换到「生图估算」，搜索陈可。打开详情核算各模型的成功张数乘单价，返回后应保留搜索、周期和视图。缺少已核实的张数或单价会显示未知，旧报告需要重新扫描。平台积分和折算金额在「平台消费」独立查询。
- 进入「角色与权限」，改变一个功能开关后预览，检查直接、继承成员和重启提示。点成员进入权限页，返回仍可查看草稿。版本冲突时先重新比较。需要新版网关返回 inheritedFrom 才能完整识别内置财务角色的继承关系。
- 在待办中检查成员配置，进入运行状态。展开「模型与服务」并查看项目日志与租户日志。检查浅色、深色及移动端导航。

在前端目录执行以下命令。浏览器回归测试要求预览服务、Vite、Python Playwright 和本机 Chrome 已启动或可用。冲突、受限菜单和 401 使用浏览器请求拦截模拟。

```powershell
npm run lint
npm run build
npm test
```

## 接入与范围

- 可在启动 Vite 前设置 BAOLUO_API 指向获授权的本地 Console 后端。保留后端登录、同源及 WebSocket 来源校验。指向真实服务后，成员、角色、项目操作可能写入真实数据。前端菜单可见性不能替代后端授权。
- 生产构建输出到 ../console/web/react/，静态资源前缀为 /static/react/。`npm run build:static` 会把该入口发布为默认 `console/web/index.html`。本地 `npm run dev` 仍在站点根路径预览；`npm run preview` 读取同一份生产构建，可打开 [http://127.0.0.1:4186/](http://127.0.0.1:4186/) 或 `/static/react/`。
- Vue 管理台源码、`console/web/arco/` 和 `/vue` 入口已移除。`console/web/release-viewer/` 是独立功能，不得被构建脚本清空。
- 本版覆盖工作台、成员、角色、使用分析、平台消费（含日志明细）、内容运营、模型、设置与管理员页面。

## 正式交付

React 是唯一默认入口。新模型选择、思考档位、租户周额度与 Credits 校准在「模型管理」。体验数据和采集开关在「使用分析」。在「统一存储」分别查看货号封面、图库和图片 Redis 计数。未启用公共服务时显示不可用，菜单显示本身不能证明缓存已启用。

新页面先接入 React 路由与管理员菜单。共享 API、类型、反馈导出和菜单逻辑位于 `../shared/baoluo/`。交付前按[交付核对说明](../tools/release/README.md)检查静态文件和运行进程，并确认旧 Vue 目录与入口均已退役。
