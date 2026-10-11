// 右侧滑出抽屉：目前只有"日志"这一个用途，但内容/标题都是通用的 setter，
// 以后别的页面（比如权益编辑）要用同一个抽屉不用改这个文件。
let onCloseCb = null;

export function openDrawer(title) {
  document.getElementById('drawerTitle').textContent = title;
  document.getElementById('drawerBackdrop').classList.add('open');
}

export function closeDrawer() {
  document.getElementById('drawerBackdrop').classList.remove('open');
  const cb = onCloseCb;
  onCloseCb = null;
  cb?.();
}

export function setDrawerContent(text) {
  document.getElementById('drawerLog').textContent = text;
}

export function appendDrawerContent(line) {
  const pre = document.getElementById('drawerLog');
  pre.textContent += (pre.textContent ? '\n' : '') + line;
  pre.scrollTop = pre.scrollHeight;
}

export function onDrawerClose(cb) {
  onCloseCb = cb;
}

// module 脚本在 DOM 解析完之后才执行（等同 defer），这里直接拿元素是安全的。
document.getElementById('drawerBackdrop')?.addEventListener('click', e => {
  if (e.target.id === 'drawerBackdrop') closeDrawer();
});
document.getElementById('drawerClose')?.addEventListener('click', closeDrawer);
