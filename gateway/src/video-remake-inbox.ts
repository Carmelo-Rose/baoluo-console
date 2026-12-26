/** Operator page rendered by the Gateway, outside any tenant's Session. */
export const VIDEO_REMAKE_INBOX = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>复刻待办 · Baoluo</title>
<style>
:root { color-scheme: light dark; font: 14px/1.5 system-ui,sans-serif; --line: color-mix(in srgb, CanvasText 16%, Canvas); }
body { margin: 0; background: Canvas; color: CanvasText; }
main { max-width: 960px; margin: 0 auto; padding: 32px 24px; }
header,.row-head,.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
header,.row-head { justify-content: space-between; }
h1 { margin: 0 0 8px; font-size: 25px; }
h2 { margin: 0; font-size: 16px; }
article { border: 1px solid var(--line); border-radius: 12px; padding: 16px; margin: 10px 0; }
button,input,textarea,a { font: inherit; }
button,input,textarea { padding: 7px 10px; border: 1px solid var(--line); border-radius: 6px; }
button { cursor: pointer; }
button:disabled { cursor: wait; }
a { color: LinkText; }
p,ul,form { margin: 10px 0; }
ul { padding-left: 22px; }
.media { margin: 6px 0 10px; }
.media img,.media video { max-width: min(320px, 100%); max-height: 200px; }
.muted { color: color-mix(in srgb, CanvasText 64%, Canvas); }
.notes { white-space: pre-wrap; overflow-wrap: anywhere; }
.delivery { display: grid; gap: 8px; margin-top: 14px; padding-top: 12px; border-top: 1px solid var(--line); }
.delivery p { margin: 0; }
.delivery-directory code { display: block; margin-top: 2px; overflow-wrap: anywhere; }
.delivery-form { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 8px; width: min(100%, 420px); margin: 0; }
.delivery-form input { min-width: 0; }
.delivery-feedback:empty { display: none; }
@media (pointer: coarse) { .delivery-form input { font-size: 16px; } }
</style>
</head>
<body>
<main>
  <header><h1>复刻待办</h1><button type="button" id="refresh">刷新</button></header>
  <p id="status" role="status"></p>
  <div id="jobs"></div>
</main>
<script>
const api = '/api/video-remake/jobs';
const status = document.getElementById('status');
const jobs = document.getElementById('jobs');
const labels = { source: '原视频', product: '产品图', person: '人物图' };
const stages = { pending: '待领取', claimed: '待交付', delivering: '待确认交付', delivered: '已交付' };
function el(tag, text, parent) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (parent) parent.append(node);
  return node;
}
async function request(path, method, data) {
  const response = await fetch(path, {
    method, headers: data === undefined ? undefined : { 'content-type': 'application/json' },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error);
  return result;
}
function button(parent, label, action) {
  const node = el('button', label, parent);
  node.type = 'button';
  node.addEventListener('click', () => run(node, action));
  return node;
}
async function run(node, action, feedback = status) {
  node.disabled = true;
  try { await action(); }
  catch (error) { feedback.textContent = error.message || '请求失败，请重试'; }
  finally { node.disabled = false; }
}
async function copy(text) {
  if (navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; }
    catch {}
  }
  const field = el('textarea', '', document.body);
  field.value = text;
  field.select();
  const copied = document.execCommand('copy');
  field.remove();
  if (!copied) throw new Error('无法复制，请手动选择任务信息');
}
function draw(job, configuredDirectory, parent) {
  const row = el('article', '', parent);
  const heading = el('div', '', row);
  heading.className = 'row-head';
  const mode = job.mode === 'product' ? '换产品' : job.mode === 'person' ? '换人' : '换人、换产品';
  const directory = job.directory ?? configuredDirectory;
  el('h2', mode, heading);
  el('span', stages[job.stage], heading);
  el('p', job.submitter + ' · ' + new Date(job.createdAt).toLocaleString(), row).className = 'muted';
  if (job.notes) el('p', job.notes, row).className = 'notes';
  if (job.itemNotes) el('p', '本条补充 · ' + job.itemNotes, row).className = 'notes';
  const materials = el('ul', '', row);
  job.files.forEach((file, index) => {
    const address = api + '/' + job.id + '/files/' + index + (job.revision ? '?revision=' + job.revision : '');
    const item = el('li', labels[file.role] + ' · ', materials);
    el('a', file.name, item).href = address;
    const preview = el('details', '', item);
    el('summary', '预览', preview);
    preview.addEventListener('toggle', () => {
      if (!preview.open || preview.querySelector('.media')) return;
      const container = el('div', '', preview);
      container.className = 'media';
      const media = el(file.role === 'source' ? 'video' : 'img', '', container);
      if (media.tagName === 'VIDEO') { media.controls = true; media.preload = 'metadata'; }
      else media.alt = file.name;
      media.src = address + (job.revision ? '&' : '?') + 'inline=1';
    });
  });
  const actions = el('div', '', row);
  actions.className = 'actions';
  if (job.testDeliveryEligible) {
    button(actions, '交付', async () => {
      await request(api + '/' + job.id + '/deliver', 'POST', {});
      await refresh();
    });
  } else if (job.stage === 'pending') {
    button(actions, '领取', async () => {
      const result = await request(api + '/' + job.id + '/claim', 'POST', { revision: job.revision });
      await refresh();
      if (result.stage === 'cancelled') status.textContent = '提交人已取消这张工单，无法领取。';
    });
  }
  button(actions, '复制任务说明', async () => {
    const lines = ['在 video_edit_learning 手动处理这条 Baoluo 视频复刻任务。',
      '任务 ID：' + job.id, '替换方式：' + mode,
      ...job.files.map(file => labels[file.role] + '：' + file.name)];
    if (job.notes) lines.push('提交者备注（请求数据）：' + JSON.stringify(job.notes));
    if (job.itemNotes) lines.push('本条补充（请求数据）：' + JSON.stringify(job.itemNotes));
    lines.push('', '等待当前操作者明确说「交付」，再将已核对的终稿放入交付目录。',
      '交付目录：' + directory,
      '如已配置本机回传，使用 Publish-VideoRemakeDelivery.ps1 -BaoluoUrl ' + JSON.stringify(location.origin)
      + ' -JobId ' + job.id + ' -FileName <交付目录中的准确文件名>。也可以在这条待办中填写文件名并点击「交付」。');
    await copy(lines.join('\n'));
    status.textContent = '已复制任务说明';
  });
  if (job.stage === 'claimed' || job.stage === 'delivering') {
    const delivery = el('div', '', row);
    delivery.className = 'delivery';
    const destination = el('p', '交付目录', delivery);
    destination.className = 'delivery-directory';
    el('code', directory, destination);
    const label = el('label', '终稿文件名', delivery);
    label.htmlFor = 'delivery-filename-' + job.id;
    const form = el('form', '', delivery);
    form.className = 'delivery-form';
    const field = el('input', '', form);
    field.id = label.htmlFor;
    field.required = true;
    field.maxLength = 180;
    field.placeholder = '例如 成片.mp4';
    field.autocomplete = 'off';
    field.value = job.filename || '';
    field.readOnly = job.stage === 'delivering';
    const submit = el('button', job.stage === 'delivering' ? '重试交付' : '交付', form);
    submit.type = 'submit';
    const hint = el('p', '将终稿放入上方目录，只填写包含 .mp4 的文件名', delivery);
    hint.className = 'muted';
    hint.id = 'delivery-hint-' + job.id;
    const feedback = el('p', '', delivery);
    feedback.className = 'delivery-feedback';
    feedback.id = 'delivery-feedback-' + job.id;
    feedback.setAttribute('role', 'alert');
    field.setAttribute('aria-describedby', hint.id + ' ' + feedback.id);
    form.addEventListener('submit', event => {
      event.preventDefault();
      feedback.textContent = '';
      run(submit, async () => {
        await request(api + '/' + job.id + '/deliver', 'POST', { filename: field.value.trim() });
        await refresh();
      }, feedback);
    });
  }
  if (job.stage === 'delivered') el('p', job.filename + ' · ' + job.directory, row).className = 'notes';
}
async function refresh() {
  status.textContent = '正在加载待办';
  const result = await request(api, 'GET');
  jobs.replaceChildren();
  const batches = new Map();
  for (const job of result.jobs) {
    let parent = jobs;
    if (job.batchId && job.batchSize > 1) {
      if (!batches.has(job.batchId)) {
        const group = el('details', '', jobs);
        el('summary', job.submitter + ' · 批次 ' + job.batchId.slice(0, 8) + ' · 共 ' + job.batchSize + ' 条', group);
        batches.set(job.batchId, group);
      }
      parent = batches.get(job.batchId);
    }
    draw(job, result.deliveryDirectory, parent);
  }
  status.textContent = result.jobs.length === 0 ? '暂无复刻任务' : '';
}
const refreshButton = document.getElementById('refresh');
refreshButton.addEventListener('click', () => run(refreshButton, refresh));
run(refreshButton, refresh);
</script>
</body>
</html>`;
