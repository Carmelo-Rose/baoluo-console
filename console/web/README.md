# Baoluo 管理台静态入口

当前默认入口由 ../../frontend-react/ 生成，预构建产物位于本目录的 react/，静态资源前缀为 /static/react/。旧版 Vue 3 + Arco 预构建产物完整保留在 arco/，通过 /vue 作为替补入口。

在开发机的 frontend-react/ 执行 npm ci 和 npm run build:static。构建将静态文件写入本目录的 react/，并更新 index.html。旧版 Vue 仍可在 frontend/ 执行 npm run build，默认只刷新 arco/，不会覆盖 React 首页；需要紧急回切时再执行 node scripts/publish-static.mjs --set-default。必须将入口与完整 react/、arco/、release-viewer/ 一起部署。服务机不执行 npm 安装或构建，FastAPI 的 / 和 /static 挂载不变。

静态响应继续使用 Cache-Control: no-cache；构建资源包含内容哈希。长期打开的旧页面若遇到已退役的异步资源，会正常重新加载入口，未保存的权限或收件人修改仍由离开提醒保护。

接口继续使用独立管理员的 HttpOnly Cookie；浏览器不持有 Gateway 服务凭据。旧 #/projects、#/tasks、#/admins 和 #/baoluo/* 链接保持可用，默认首页改为 #/overview。