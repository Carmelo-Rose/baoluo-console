// fetch 封装 + 认证：Stage 5 起走 console-sid cookie 会话（HttpOnly，服务端设的，
// 浏览器自动带，这里只需要 credentials:'include'，不用再手工拼 header）。
// 401 = 没登录/会话过期，跳登录页；已经在登录页时不重复跳，把服务端的错误
// 详情（比如"用户名或密码错误"）原样抛出去，让登录表单自己显示。
const LOGIN_ROUTE = '#/login';

export async function api(path, opts) {
  opts = opts || {};
  const res = await fetch(path, { ...opts, credentials: 'include' });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      const body = await res.json();
      detail = body.detail || body.error || detail;
    } catch (e) {
      // 响应体不是 JSON，就用 statusText
    }
    if (res.status === 401 && location.hash !== LOGIN_ROUTE) {
      location.hash = LOGIN_ROUTE;
      location.reload();
    }
    throw new Error(detail);
  }
  if (res.status === 204) return null;
  return res.json();
}
