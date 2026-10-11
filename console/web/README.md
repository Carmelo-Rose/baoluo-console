# Baoluo 管理台静态入口

当前入口由 ../../frontend/ 中的 Vue 3 + Arco Design Vue 工程生成。布局适配 Arco Design Pro 的官方模板；组件、图标、菜单、表格、表单、弹窗和抽屉复用 Arco。

在开发机的 console/frontend/ 执行 npm ci、npm run test 和 npm run build。构建将静态文件写入本目录的 arco/，并更新 index.html。必须将入口与完整 arco/ 目录一起部署。服务机不执行 npm 安装或构建，FastAPI 的 / 和 /static 挂载不变。

旧版原生前端文件保留为回滚参照，不再由当前入口加载。回滚时恢复旧版 index.html 即可，不恢复账号或业务数据。

静态响应继续使用 Cache-Control: no-cache；构建资源包含内容哈希。长期打开的旧页面若遇到已退役的异步资源，会正常重新加载入口，未保存的权限或收件人修改仍由离开提醒保护。

接口继续使用独立管理员的 HttpOnly Cookie；浏览器不持有 Gateway 服务凭据。旧 #/projects、#/tasks、#/admins 和 #/baoluo/* 链接保持可用，默认首页改为 #/overview。