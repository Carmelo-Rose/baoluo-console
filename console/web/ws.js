// /ws/ui 连接 + 一个极简事件总线：views 订阅自己关心的消息类型，不用经
// app.js 转发，加新页面时不用回来改这个文件或 app.js。
// 认证走 console-sid cookie——WS 握手请求跟普通 HTTP 请求一样会自动带上
// 同源 cookie，不需要像以前那样把 token 拼进 URL 查询参数。

const RECONNECT_MIN = 1000;
const RECONNECT_MAX = 10000;

const listeners = new Map(); // type -> Set<fn>；'*' 订阅全部消息
let ws = null;
let reconnectDelay = RECONNECT_MIN;

export function on(type, handler) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(handler);
  return () => listeners.get(type)?.delete(handler);
}

function emit(msg) {
  listeners.get(msg.type)?.forEach(fn => safeCall(fn, msg));
  listeners.get('*')?.forEach(fn => safeCall(fn, msg));
}

function safeCall(fn, msg) {
  try {
    fn(msg);
  } catch (e) {
    console.error('ws 事件处理失败', msg.type, e);
  }
}

export function connect(onStatusChange) {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws/ui`);

  ws.onopen = () => {
    reconnectDelay = RECONNECT_MIN;
    onStatusChange?.('connected');
  };
  ws.onclose = () => {
    onStatusChange?.('disconnected');
    setTimeout(() => connect(onStatusChange), reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX);
  };
  ws.onerror = () => ws.close();
  ws.onmessage = ev => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch (e) {
      return;
    }
    emit(msg);
  };
}
