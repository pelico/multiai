let sites = [];
let blacklist = []; // 代理黑名单关键词：URL 命中即必须配代理才能访问
let includeInSend = new Set(); // 参与同步发送的 siteId
let queue = [];

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];

function toast(msg, err) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast' + (err ? ' error' : '');
  t.hidden = false;
  clearTimeout(t._t);
  t._t = setTimeout(() => { t.hidden = true; }, 3500);
}

function fmtShort(ts) {
  const d = new Date(ts), p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function countdown(ts) {
  const s = Math.floor((ts - Date.now()) / 1000);
  if (s <= 0) return '即将发送';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h ? `${h}时${m}分${sec}秒后` : m ? `${m}分${sec}秒后` : `${sec}秒后`;
}
function openSites() { return sites.filter(s => s.open); }
function sendTargets() { return openSites().filter(s => includeInSend.has(s.id)).map(s => s.id); }

// ===== 平铺区 =====
function isLocked(s) {
  const u = String(s.url || '').toLowerCase();
  return blacklist.some(k => {
    const kw = String(k || '').trim().toLowerCase();
    return kw && u.includes(kw);
  });
}

function renderGrid() {
  const list = openSites();
  $('#grid').style.gridTemplateColumns = `repeat(${list.length || 1}, 1fr)`;
  $('#paneCount').textContent = list.length ? `${list.length} 个窗口等宽平铺` : '没有打开的站点，请到设置里添加';
  $('#grid').innerHTML = list.map(s => `
    <div class="pane" data-site="${s.id}">
      <div class="pane-strip">
        <span class="st" id="dot-${s.id}"></span>
        <b>${s.name}</b>
        ${s.proxy ? '<span class="tag proxy">代理</span>' : ''}
        ${isLocked(s) && !s.proxy ? '<span class="tag stealth" title="命中代理黑名单，未配置代理禁止访问">🔒</span>' : ''}
        ${s.stealth ? '<span class="tag stealth">无痕</span>' : ''}
        <span class="spacer"></span>
        <button class="pane-reload" data-reload="${s.id}" title="重新加载此窗口">⟳</button>
        <label class="opt"><input type="checkbox" data-sel="${s.id}" ${includeInSend.has(s.id) ? 'checked' : ''}/>发送</label>
      </div>
      <div class="pane-body">${isLocked(s) && !s.proxy ? '<div class="pane-locked"><span>🔒</span><b>需要代理</b><p>这个站点在黑名单里，<br />在设置里填上代理就可以打开啦。</p></div>' : ''}</div>
    </div>`).join('') || '<div class="pane empty">没有打开的站点，请到设置里添加</div>';
  requestAnimationFrame(computeBounds);
}

function computeBounds() {
  const map = {};
  $$('#grid .pane[data-site]').forEach(p => {
    const body = p.querySelector('.pane-body');
    const r = body.getBoundingClientRect();
    map[p.dataset.site] = { x: r.left, y: r.top, width: r.width, height: r.height };
  });
  window.api.syncViews(map);
}

// ===== 发送 =====
function buildText(base) {
  const parts = [];
  $$('#presetRow input[data-p]:checked').forEach(cb => parts.push(cb.dataset.p));
  const extra = $('#extraInput').value.trim();
  if (extra) parts.push(extra);
  return parts.length ? base + '\n\n【要求】' + parts.join(' ') : base;
}

function send() {
  const raw = $('#msgInput').value.trim();
  if (!raw) return toast('请输入内容', true);
  const locked = sendTargets().filter(id => isLocked(sites.find(s => s.id === id) || {}));
  if (locked.length) {
    const names = locked.map(id => (sites.find(s => s.id === id) || {}).name).join('、');
    return toast(`[${names}] 已开启代理锁，请先配置代理`, true);
  }
  const ids = sendTargets();
  if (!ids.length) return toast('没有参与发送的站点（在窗格标题栏勾选"发送"）', true);
  const text = buildText(raw);
  $('#msgInput').value = '';
  $('#sendBtn').disabled = true;
  window.api.sendNow(ids, text);
}

// ===== 队列面板 =====
function renderQueue() {
  const name = (id) => (sites.find(s => s.id === id) || {}).name || id;
  const st = { pending: '等待', sending: '发送中', sent: '已发送', cancelled: '已取消', failed: '失败' };
  const pend = queue.filter(q => q.status === 'pending').length;
  $('#qCount').textContent = pend ? `${pend} 个等待中 · 共 ${queue.length} 条` : `共 ${queue.length} 条`;
  const shown = queue.slice().reverse()
    .sort((a, b) => (a.status === 'pending' ? 0 : a.status === 'failed' ? 1 : 2) - (b.status === 'pending' ? 0 : b.status === 'failed' ? 1 : 2))
    .slice(0, 3);
  $('#qList').innerHTML = shown.map(q => `
    <div class="q-item">
      <span class="q-status ${q.status}">${st[q.status] || q.status}</span>
      <span class="q-text" title="${String(q.text).replace(/"/g, '&quot;')}">→ [${q.siteIds.map(name).join(',')}] ${q.text}</span>
      <span class="q-meta" data-qid="${q.id}">${q.status === 'pending' ? countdown(q.sendAt) : fmtShort(q.sendAt)}</span>
      ${q.status === 'pending'
        ? `<button class="btn small" data-cancel="${q.id}">取消</button>`
        : q.status === 'failed'
          ? `<button class="btn small" data-retry="${q.id}" title="立即再发一次">重发</button>
             <button class="btn small" data-resched="${q.id}" title="选个新时间再发">重定</button>
             <button class="btn small" data-del="${q.id}">删除</button>`
          : `<button class="btn small" data-del="${q.id}">删除</button>`}
    </div>`).join('') || '<p class="note">暂无任务</p>';
}
setInterval(() => {
  $$('.q-meta').forEach(el => {
    const q = queue.find(x => x.id === Number(el.dataset.qid));
    if (q && q.status === 'pending') el.textContent = countdown(q.sendAt);
  });
}, 1000);

function renderQueueData(list) { queue = list; renderQueue(); }

// ===== 事件 =====
function bindEvents() {
  window.addEventListener('resize', () => requestAnimationFrame(computeBounds));

  $('#settingsBtn').addEventListener('click', () => window.api.openSettings());
  $('#minBtn').addEventListener('click', () => window.api.winMin());
  $('#maxBtn').addEventListener('click', () => window.api.winMax());
  $('#closeBtn').addEventListener('click', () => window.api.winClose());

  $('#sendBtn').addEventListener('click', send);
  $('#scheduleBtn').addEventListener('click', () => {
    const raw = $('#msgInput').value.trim();
    if (!raw) return toast('先输入内容，再点定时', true);
    const ids = sendTargets();
    if (!ids.length) return toast('没有参与发送的站点', true);
    const text = buildText(raw);
    $('#msgInput').value = '';
    window.api.openSchedule({ text, siteIds: ids });
  });

  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); send(); }
  });

  document.addEventListener('click', e => {
    const t = e.target;
    if (t.dataset.cancel !== undefined && t.dataset.cancel) {
      window.api.queueCancel(Number(t.dataset.cancel));
    } else if (t.dataset.del !== undefined && t.dataset.del) {
      window.api.queueDelete(Number(t.dataset.del));
    } else if (t.dataset.retry !== undefined && t.dataset.retry) {
      window.api.queueRetry(Number(t.dataset.retry));
      toast('正在重发…');
    } else if (t.dataset.resched !== undefined && t.dataset.resched) {
      window.api.queueResched(Number(t.dataset.resched));
    } else if (t.dataset.reload) {
      window.api.reloadView(t.dataset.reload);
    }
  });

  document.addEventListener('change', e => {
    const t = e.target;
    if (t.dataset.sel) {
      if (t.checked) includeInSend.add(t.dataset.sel); else includeInSend.delete(t.dataset.sel);
    } else if (t.closest && t.closest('.preset')) {
      t.closest('.preset').classList.toggle('on', t.checked);
    }
  });
}

// ===== 主进程推送 =====
window.api.onPush(msg => {
  const { type, data } = msg;
  if (type === 'send-result') {
    if (data.ok) toast(`[${data.siteId}] 已发送 ✓`);
    else toast(`[${data.siteId}] ${data.error}`, true);
  } else if (type === 'send-done') {
    $('#sendBtn').disabled = false;
  } else if (type === 'sites-changed') {
    // 设置窗口里增删/开关站点后，刷新本窗口
    refreshSites();
  } else if (type === 'queue-updated') {
    window.api.queueList().then(renderQueueData);
  } else if (type === 'queue-sent') {
    toast('定时任务已发送 ✓');
  } else if (type === 'smart-rescheduled') {
    toast(`检测到用量限额，已自动改期重发（${data.count} 个任务，见队列）`);
  } else if (type === 'continue-clicked') {
    toast(`[${data.siteName}] 已自动点击"${data.text}"`);
  } else if (type === 'proxy-applying') {
    toast('代理应用中…');
  } else if (type === 'proxy-applied') {
    toast('代理已生效，窗格已重载');
  } else if (type === 'view-loaded') {
    const dot = document.getElementById('dot-' + data.siteId);
    if (dot) dot.classList.add('loaded');
  } else if (type === 'view-loading') {
    const dot = document.getElementById('dot-' + data.siteId);
    if (dot) dot.classList.remove('loaded');
  } else if (type === 'load-error') {
    toast(`[${data.siteName}] 页面加载失败: ${data.error}（检查代理设置）`, true);
  }
});

async function refreshSites() {
  sites = await window.api.listSites();
  try { blacklist = (await window.api.getConfig()).proxyBlacklist || []; } catch (e) {}
  const openIds = new Set(openSites().map(s => s.id));
  for (const id of [...includeInSend]) if (!openIds.has(id)) includeInSend.delete(id);
  for (const s of openSites()) includeInSend.add(s.id);
  renderGrid();
}

// ===== 启动 =====
(async function init() {
  bindEvents();
  await refreshSites();
  renderQueueData(await window.api.queueList());
})();
