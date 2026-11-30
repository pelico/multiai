const { app, BrowserWindow, WebContentsView, ipcMain, session, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');

// 固定 userData 目录：开发与打包版共用同一份登录数据（Partitions 分区、站点配置不受改名影响）
app.setPath('userData', path.join(app.getPath('appData'), 'multi-agent-chat'));

const CONFIG_PATH = path.join(__dirname, 'sites.json');
const QUEUE_PATH = path.join(__dirname, 'queue.json');
const APPCFG_PATH = path.join(__dirname, 'config.json');

// 隐藏自动化特征: navigator.webdriver=false
app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');
// 全局 UA 清洗：所有 session/ServiceWorker 默认继承，网络层不再出现 Electron 标识
app.userAgentFallback = app.userAgentFallback.replace(/\s?Electron\/[\d.]+/i, '');

// 同步发送：并发同时发出（各站点服务商不同，且已是模拟真人输入，无需错峰）
// 自动点"继续"的扫描间隔
const CONTINUE_INTERVAL = 5000;

let sites = loadJSON(CONFIG_PATH, []);
let queue = loadJSON(QUEUE_PATH, []);
// 全局配置：代理黑名单（URL 命中关键词的站点，未配代理一律禁止访问）
let appCfg = loadJSON(APPCFG_PATH, { proxyBlacklist: ['claude', 'google', 'grok'] });
if (!Array.isArray(appCfg.proxyBlacklist)) appCfg.proxyBlacklist = [];
let queueSeq = queue.reduce((m, q) => Math.max(m, q.id), 0) + 1;
let win = null; // 主窗口
let settingsWin = null; // 设置子窗口
let schedWin = null; // 定时子窗口
let schedDraft = null; // 待定时的 {text, siteIds}
let viewsHidden = false;
const views = new Map(); // siteId -> WebContentsView
let boundsMap = {}; // siteId -> {x,y,width,height}
const deletedSiteIds = []; // 待清理用户数据的站点id

function loadJSON(p, fallback) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return fallback; }
}
function saveJSON(p, data) {
  try { fs.writeFileSync(p, JSON.stringify(data, null, 2), 'utf8'); } catch (e) {}
}
function saveSites() { saveJSON(CONFIG_PATH, sites); }
function saveQueue() { saveJSON(QUEUE_PATH, queue); }
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }
function getSite(id) { return sites.find(s => s.id === id); }
// 代理黑名单判定：站点 URL 命中任一关键词（不区分大小写）且未配置代理 → 禁止访问
function isLocked(site) {
  if ((site.proxy || '').trim()) return false; // 已配代理，放行
  const u = String(site.url || '').toLowerCase();
  return (appCfg.proxyBlacklist || []).some(k => {
    const kw = String(k || '').trim().toLowerCase();
    return kw && u.includes(kw);
  });
}
function siteUrl(site) {
  return /^https?:\/\//.test(site.url) ? site.url : 'https://' + site.url;
}
const proxyTimers = {}; // siteId -> 防抖定时器，避免连续修改代理时反复重载

function push(type, data) {
  const msg = { type, data };
  for (const w of [win, settingsWin, schedWin]) {
    if (w && !w.isDestroyed()) w.webContents.send('push', msg);
  }
}

// ---------- 代理 ----------
async function applyProxy(site) {
  try {
    const ses = session.fromPartition('persist:' + site.id);
    const p = (site.proxy || '').trim();
    if (!p) { await ses.setProxy({ mode: 'system' }); return; }
    // Chromium proxyRules 只认 [scheme=]host:port，把用户友好的写法规范化
    // http://host:port 或 https://host:port → host:port（对 http/https 都走该代理）
    // socks5://host:port → socks5=host:port
    let rules = p;
    const m = p.match(/^(https?|socks[45]?):\/\/(.+)$/i);
    if (m) {
      const scheme = m[1].toLowerCase();
      rules = scheme.startsWith('socks') ? scheme + '=' + m[2] : m[2];
    }
    await ses.setProxy({ mode: 'fixed_servers', proxyRules: rules });
  } catch (e) {}
}

// ---------- 窗格视图 ----------
function cleanUA() {
  // 去掉 UA 里的 Electron 标识，伪装成标准 Chrome（版本与内核一致）
  return app.userAgentFallback.replace(/\s?Electron\/[\d.]+/i, '');
}

// 带重试的加载：网络类错误自动重试一次（ERR_ABORTED 除外，那是新导航打断了旧加载）
function loadWithRetry(v, site, isRetry) {
  const netErr = /CONNECTION|PROXY|TIMED_OUT|NAME_NOT_RESOLVED|RESET|INTERNET/i;
  v.webContents.loadURL(siteUrl(site)).catch(err => {
    const msg = String(err.message || err);
    if (isRetry || !netErr.test(msg)) {
      push('load-error', { siteId: site.id, siteName: site.name, error: msg });
      return;
    }
    setTimeout(() => {
      if (!v.webContents.isDestroyed()) loadWithRetry(v, site, true);
    }, 2500);
  });
}

function createView(site) {
  const v = new WebContentsView({
    webPreferences: {
      partition: 'persist:' + site.id,
      // contextIsolation 必须关掉，伪装脚本(site-preload.js)的修改才能被页面读到
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'site-preload.js')
    }
  });
  views.set(site.id, v);
  if (win && !viewsHidden) win.contentView.addChildView(v);
  // 网络层伪装：UA + Client Hints（Sec-CH-UA*）请求头，与 JS 层指纹保持一致
  const ua = cleanUA();
  const mVer = ua.match(/Chrome\/(\d+)/);
  const mv = mVer ? mVer[1] : '130';
  const ses = v.webContents.session;
  ses.setUserAgent(ua);
  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const h = details.requestHeaders;
    h['User-Agent'] = ua;
    h['Sec-CH-UA'] = '"Not?A_Brand";v="24", "Chromium";v="' + mv + '", "Google Chrome";v="' + mv + '"';
    h['Sec-CH-UA-Mobile'] = '?0';
    h['Sec-CH-UA-Platform'] = '"Windows"';
    callback({ requestHeaders: h });
  });
  // 关键：先套用该站点配置的代理，再加载页面
  applyProxy(site).then(() => loadWithRetry(v, site));
  v.webContents.on('did-finish-load', () => {
    push('view-loaded', { siteId: site.id });
  });
  v.webContents.on('did-start-loading', () => {
    push('view-loading', { siteId: site.id });
  });
  return v;
}

function destroyView(id) {
  const v = views.get(id);
  if (!v) return;
  if (win) win.contentView.removeChildView(v);
  try { v.webContents.close(); } catch (e) {}
  views.delete(id);
}

function syncViews() {
  if (!win || win.isDestroyed()) return;
  const wanted = sites.filter(s => s.open);
  for (const id of [...views.keys()]) {
    const s = getSite(id);
    // 已删除 / 关闭 / 代理锁生效(未配代理) → 销毁视图
    if (!s || !s.open || isLocked(s)) destroyView(id);
  }
  for (const s of wanted) {
    if (!views.has(s.id) && !isLocked(s)) createView(s);
  }
  if (viewsHidden) return;
  for (const s of wanted) {
    const v = views.get(s.id);
    const r = boundsMap[s.id];
    if (!v) continue;
    // 确保视图已挂载（从设置弹窗恢复时需要重新 addChildView）
    if (!win.contentView.children.includes(v)) win.contentView.addChildView(v);
    if (r) {
      v.setBounds({
        x: Math.round(r.x), y: Math.round(r.y),
        width: Math.round(r.width), height: Math.round(r.height)
      });
    }
  }
}

function hideViews() {
  viewsHidden = true;
  if (win) for (const v of views.values()) win.contentView.removeChildView(v);
}

function showViews() {
  viewsHidden = false;
  syncViews();
}

// ---------- 设置子窗口（预创建 + 关闭仅隐藏，秒开） ----------
function getSettingsWin() {
  if (settingsWin && !settingsWin.isDestroyed()) return settingsWin;
  settingsWin = new BrowserWindow({
    width: 780, height: 560, show: false,
    parent: win, minimizable: false, maximizable: false,
    title: '设置', backgroundColor: '#faf9f5',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, nodeIntegration: false
    }
  });
  settingsWin.webContents.on('console-message', (e, level, message) => {
    console.log('[settings]', typeof message === 'string' ? message : (e && e.message) || '');
  });
  settingsWin.loadFile(path.join(__dirname, 'renderer', 'settings.html'));
  // 点 ✕ 只隐藏，下次打开免加载
  settingsWin.on('close', (e) => {
    if (!app.quitting) { e.preventDefault(); settingsWin.hide(); }
  });
  settingsWin.on('closed', () => { settingsWin = null; });
  return settingsWin;
}

// ---------- 发送脚本 ----------
function buildSendScript(site, text) {
  const cfg = JSON.stringify({
    inputSel: (site.selectors && site.selectors.input) || 'textarea',
    sendSel: (site.selectors && site.selectors.send) || ''
  });
  return `(function(){
  var cfg = ${cfg};
  var text = ${JSON.stringify(text)};
  try {
    var el = document.querySelector(cfg.inputSel);
    if (!el) return { ok: false, error: '未找到输入框: ' + cfg.inputSel };
    el.focus();
    if (el.isContentEditable) {
      document.execCommand('selectAll', false, null);
      document.execCommand('insertText', false, text);
    } else {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      var setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    var btn = cfg.sendSel ? document.querySelector(cfg.sendSel) : null;
    if (btn) { btn.click(); return { ok: true, via: 'button' }; }
    // 不派发合成键盘事件(可被 isTrusted 检测)，回车由主进程用可信输入完成
    return { ok: true, via: 'enter-needed' };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
})()`;
}

function buildFocusScript(site) {
  const inputSel = JSON.stringify((site.selectors && site.selectors.input) || 'textarea');
  return `(function(){
  try {
    var el = document.querySelector(${inputSel});
    if (!el) return false;
    el.focus();
    return true;
  } catch (e) { return false; }
})()`;
}

// 通用找输入框：扫描所有可见输入控件，取最靠下最靠右的（聊天输入框在底部）
function buildFindInputScript() {
  return `(function(){
  try {
    var cands = Array.prototype.slice.call(
      document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]')
    ).filter(function(el) {
      var r = el.getBoundingClientRect();
      if (r.width < 50 || r.height < 15) return false;
      var cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && cs.pointerEvents !== 'none';
    });
    if (!cands.length) return { ok: false, error: '页面上没有可见的输入框' };
    cands.sort(function(a, b) {
      var ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      return (rb.top + rb.left * 0.1) - (ra.top + ra.left * 0.1);
    });
    var el = cands[0];
    var r = el.getBoundingClientRect();
    return { ok: true, tag: el.tagName,
      x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  } catch (e) { return { ok: false, error: String(e) }; }
})()`;
}

// 粘贴后找发送按钮：按"发送/send/提交/箭头"特征打分，返回按钮中心坐标（供可信鼠标点击）
function buildFindSendButtonScript() {
  return `(function(){
  try {
    var nodes = document.querySelectorAll('button, [role="button"], [aria-label], [title]');
    var best = null;
    for (var i = 0; i < nodes.length; i++) {
      var b = nodes[i];
      var r = b.getBoundingClientRect();
      if (r.width < 12 || r.width > 90 || r.height < 12 || r.height > 90) continue;
      if (r.top < window.innerHeight * 0.45) continue; // 发送按钮只在底部区域
      var cs = getComputedStyle(b);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') continue;
      var cls = (typeof b.className === 'string' ? b.className : '');
      var label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('title') || '') + ' '
        + (b.textContent || '') + ' ' + cls).toLowerCase();
      var score = 0;
      if (label.indexOf('发送') !== -1) score += 6;
      if (label.indexOf('send') !== -1) score += 6;
      if (label.indexOf('提交') !== -1) score += 3;
      if (cls.indexOf('send') !== -1 || cls.indexOf('submit') !== -1) score += 3;
      var use = b.querySelector('svg use');
      if (use) { var href = (use.getAttribute('xlink:href') || use.getAttribute('href') || ''); if (/send|arrow|up/i.test(href)) score += 3; }
      if (b.querySelector('svg path')) score += 1;
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') score -= 20;
      if (score >= 4 && (!best || score > best.score)) {
        best = { score: score, x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }
    if (!best) return { ok: false };
    return { ok: true, x: best.x, y: best.y };
  } catch (e) { return { ok: false, error: String(e) }; }
})()`;
}

function mouseClick(wc, x, y) {
  wc.sendInputEvent({ type: 'mouseDown', x, y, button: 'left', clickCount: 1 });
  wc.sendInputEvent({ type: 'mouseUp', x, y, button: 'left', clickCount: 1 });
}

// 发送结果回检：页面出现"发送失败"或用量上限提示 → 实际没发出去
// 顺带解析限额重置时间（如 "returns at 1:20 AM" / "Resets at 1:20 AM" / "until 1:20 AM"）
function buildSendCheckScript() {
  return `(function(){
  try {
    var t = document.body.innerText || '';
    var fail = /Failed to send|发送失败|Message failed/i.test(t);
    var m = t.match(/(?:returns|resets|until)[^0-9\\n]{0,20}\\d{1,2}:\\d{2}\\s*(AM|PM)?/i);
    var limit = /out of (free )?messages|hit your limit|Paused: Your free usage|usage limit|用量上限|额度已用|达到用量/i.test(t);
    var limitTime = m ? (m[0].match(/\\d{1,2}:\\d{2}\\s*(AM|PM)?/i) || [''])[0] : '';
    return { fail: fail, limit: limit, limitTime: limitTime };
  } catch (e) { return {}; }
})()`;
}

// 把页面上的重置时间文本换算成时间戳（已过则按明天算）
function computeResetTs(t) {
  const m = String(t || '').match(/(\d{1,2}):(\d{2})\s*(AM|PM)?/i);
  if (!m) return null;
  let h = parseInt(m[1], 10);
  const mi = parseInt(m[2], 10);
  const ap = (m[3] || '').toUpperCase();
  if (ap === 'PM' && h < 12) h += 12;
  if (ap === 'AM' && h === 12) h = 0;
  const d = new Date();
  d.setHours(h, mi, 0, 0);
  if (d.getTime() <= Date.now() + 60000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

// 智能改期：发送因限额失败且解析到重置时间 → 自动创建定时重发任务（重置后留 2 分钟缓冲）
function scheduleSmartRetry(results, text) {
  let added = 0;
  for (const r of results) {
    if (!r || r.ok || !r.resetTs) continue;
    // 去重：同一文本同一站点已有等待任务就不重复建
    if (queue.some(q => q.status === 'pending' && q.text === text && q.siteIds.includes(r.siteId))) continue;
    queue.push({
      id: queueSeq++, siteIds: [r.siteId], text,
      sendAt: r.resetTs + 120000, status: 'pending', auto: '限额自动改期'
    });
    added++;
  }
  if (added) { saveQueue(); push('queue-updated'); push('smart-rescheduled', { count: added }); }
  return added;
}

function buildContinueScript(site) {
  const kws = JSON.stringify(site.continueKeywords || ['继续', 'Continue']);
  return `(function(){
  var kws = ${kws};
  try {
    // 限额/暂停期间不点继续（此时按钮是灰的，点了也没用）
    var body = document.body.innerText || '';
    if (/out of (free )?messages|hit your limit|Paused: Your free usage/i.test(body)) return { found: false, limited: true };
    var nodes = document.querySelectorAll('button, [role="button"]');
    var best = null;
    for (var i = 0; i < nodes.length; i++) {
      var n = nodes[i];
      // 跳过禁用、下拉菜单类按钮，避免误点
      if (n.disabled || n.getAttribute('aria-disabled') === 'true' || n.getAttribute('aria-haspopup') === 'true') continue;
      if (n.offsetParent === null) continue;
      var cs = getComputedStyle(n);
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.pointerEvents === 'none') continue;
      var t = (n.textContent || '').trim();
      if (!t || t.length > 12) continue;
      var hit = false, exact = false;
      for (var j = 0; j < kws.length; j++) {
        var kw = String(kws[j]);
        if (t === kw) { hit = true; exact = true; break; }
        if (t.indexOf(kw) !== -1) hit = true;
      }
      if (!hit) continue;
      // 文字完全等于关键词的优先（"Continue" > "继续对话的选项…"）
      var score = exact ? 10 : 5;
      if (!best || score > best.score) {
        var r = n.getBoundingClientRect();
        best = { score: score, text: t,
          x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      }
    }
    if (!best) return { found: false };
    return { found: true, text: best.text, x: best.x, y: best.y };
  } catch (e) { return { found: false }; }
})()`;
}

// ---------- 发送 ----------
async function sendToSite(site, text) {
  if (!site) return { siteId: '?', ok: false, error: '站点不存在' };
  if (isLocked(site)) return { siteId: site.id, ok: false, error: '该站点已开启代理锁，未配置代理禁止访问' };
  const v = views.get(site.id);
  if (!v) return { siteId: site.id, ok: false, error: '窗格未打开' };
  try {
    // 无痕模式：真实点击输入框 → 可信 Ctrl+V 粘贴(剪贴板由调用方统一写入) → 找发送按钮可信点击 / 回退回车
    if (site.stealth) {
      const wc = v.webContents;
      const inp = await wc.executeJavaScript(buildFindInputScript(), true);
      if (!inp || !inp.ok) {
        return { siteId: site.id, ok: false, error: (inp && inp.error) || '未找到输入框，无法无痕发送' };
      }
      // 先真实点击输入框激活（有些站点不点不出现发送按钮）
      mouseClick(wc, inp.x, inp.y);
      await sleep(250);
      wc.sendInputEvent({ type: 'keyDown', keyCode: 'v', modifiers: ['control'] });
      wc.sendInputEvent({ type: 'keyUp', keyCode: 'v', modifiers: ['control'] });
      await sleep(600);
      const mode = (site.selectors && site.selectors.sendMode) || 'auto';
      let via = mode;
      // 发送前检查：页面已有用量上限横幅时，发了也白发
      const pre = await wc.executeJavaScript(buildSendCheckScript(), true).catch(() => null);
      if (pre && pre.limit) {
        return { siteId: site.id, ok: false, error: '站点提示用量已达上限，本次未发送', resetTs: computeResetTs(pre.limitTime) };
      }
      if (mode === 'ctrlenter' || mode === 'enter') {
        const mods = mode === 'ctrlenter' ? ['control'] : [];
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return', modifiers: mods });
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return', modifiers: mods });
      } else {
        // auto：粘贴后按钮通常才出现，先找按钮，找到就真实点击
        const btn = await wc.executeJavaScript(buildFindSendButtonScript(), true);
        if (btn && btn.ok) {
          mouseClick(wc, btn.x, btn.y);
          via = 'button';
        } else {
          wc.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
          wc.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
          via = 'enter';
        }
      }
      // 回检：等 2.5 秒看页面是否出现"发送失败/用量上限"（机械动作成功 ≠ 服务端收下）
      await sleep(2500);
      const chk = await wc.executeJavaScript(buildSendCheckScript(), true).catch(() => null);
      if (chk && (chk.fail || chk.limit)) {
        return {
          siteId: site.id, ok: false, via,
          error: chk.limit
            ? ('页面提示用量上限' + (chk.limitTime ? '（' + chk.limitTime + ' 重置）' : ''))
            : '页面显示发送失败（Failed to send）',
          resetTs: computeResetTs(chk.limitTime)
        };
      }
      return { siteId: site.id, ok: true, via };
    }
    const r = await v.webContents.executeJavaScript(buildSendScript(site, text), true);
    if (r && r.ok && r.via === 'enter-needed') {
      // 用浏览器级可信输入发送回车（isTrusted=true，页面无法区分真人）
      await sleep(150);
      v.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' });
      v.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' });
      // 同样回检页面结果
      await sleep(2500);
      const chk = await v.webContents.executeJavaScript(buildSendCheckScript(), true).catch(() => null);
      if (chk && (chk.fail || chk.limit)) {
        return {
          siteId: site.id, ok: false, via: 'trusted-enter',
          error: chk.limit ? '页面提示用量上限' : '页面显示发送失败（Failed to send）',
          resetTs: computeResetTs(chk.limitTime)
        };
      }
      return { siteId: site.id, ok: true, via: 'trusted-enter' };
    }
    return Object.assign({ siteId: site.id }, r || { ok: false, error: '无返回' });
  } catch (e) {
    return { siteId: site.id, ok: false, error: '注入失败: ' + (e.message || e) };
  }
}

// ---------- 定时队列 ----------
let queueRunning = false;
async function processQueue() {
  if (queueRunning) return;
  const now = Date.now();
  const due = queue.find(q => q.status === 'pending' && q.sendAt <= now);
  if (!due) return;
  queueRunning = true;
  try {
    due.status = 'sending';
    saveQueue();
    push('queue-updated');
    const prevClip = clipboard.readText();
    clipboard.writeText(due.text);
    due.results = await Promise.all(due.siteIds.map(sid => sendToSite(getSite(sid), due.text)));
    setTimeout(() => { clipboard.writeText(prevClip); }, 2500);
    due.results.forEach(r => push('send-result', r));
    // 全部失败 → 保留为"失败"状态（可重发/重定时间），有成功则视为已发送
    const okCount = due.results.filter(r => r && r.ok).length;
    due.status = (due.results.length > 0 && okCount === 0) ? 'failed' : 'sent';
    // 智能改期：限额失败的站点自动排到重置时间后重发
    scheduleSmartRetry(due.results.filter(r => r && !r.ok), due.text);
    saveQueue();
    push('queue-updated');
    push('queue-sent', { id: due.id });
  } finally {
    queueRunning = false;
  }
}

// ---------- 自动点"继续" ----------
const lastContinueAt = {}; // siteId -> 上次点击时间（防连点）
async function watchContinue() {
  const now = Date.now();
  for (const site of sites) {
    if (!site.open || !site.autoContinue) continue;
    if (isLocked(site)) continue;
    if (lastContinueAt[site.id] && now - lastContinueAt[site.id] < 8000) continue;
    const v = views.get(site.id);
    if (!v) continue;
    try {
      const r = await v.webContents.executeJavaScript(buildContinueScript(site), true);
      if (r && r.found) {
        // 可信鼠标点击（isTrusted=true），与发送同级别
        mouseClick(v.webContents, r.x, r.y);
        lastContinueAt[site.id] = Date.now();
        push('continue-clicked', { siteId: site.id, siteName: site.name, text: r.text });
      }
    } catch (e) {}
  }
}

// ---------- IPC ----------
function registerIpc() {
  ipcMain.handle('sites:list', () => sites);

  // 全局配置（代理黑名单）
  ipcMain.handle('config:get', () => appCfg);
  ipcMain.handle('config:save', (e, patch) => {
    Object.assign(appCfg, patch || {});
    if (!Array.isArray(appCfg.proxyBlacklist)) appCfg.proxyBlacklist = [];
    saveJSON(APPCFG_PATH, appCfg);
    // 黑名单变化 → 重新判定所有站点：命中的无代理站点立即上锁，解除的立即恢复
    syncViews();
    push('sites-changed');
    return { ok: true };
  });

  ipcMain.handle('site:save', (e, patch) => {
    const site = getSite(patch.id);
    if (!site) return { ok: false, error: '站点不存在' };
    const reproxy = patch.proxy !== undefined && patch.proxy !== site.proxy;
    Object.assign(site, patch);
    saveSites();
    push('sites-changed');
    if (reproxy) {
      // 代理锁生效/解除：立即同步视图（销毁或创建窗格）
      syncViews();
      // 防抖：停止改动 800ms 后才应用，避免输入过程中反复重载
      clearTimeout(proxyTimers[site.id]);
      proxyTimers[site.id] = setTimeout(() => {
        applyProxy(site).then(async () => {
          const v = views.get(site.id);
          if (!v) return;
          push('proxy-applying', site.id);
          await sleep(500); // 等代理完全生效再重载，避免切换瞬间的过渡性报错
          try {
            await v.webContents.loadURL(siteUrl(site));
          } catch (e) {
            // 代理切换后首次加载偶发失败（旧连接被断开），自动重试一次
            await sleep(2000);
            await v.webContents.loadURL(siteUrl(site)).catch(e2 => {
              push('load-error', { siteId: site.id, siteName: site.name, error: String(e2.message || e2) });
            });
          }
          push('proxy-applied', site.id);
        });
      }, 800);
    }
    return { ok: true };
  });

  ipcMain.handle('site:add', (e, { name, url }) => {
    name = (name || '').trim();
    url = (url || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    if (!name || !url) return { ok: false, error: '名称和网址必填' };
    // 简单域名校验：必须含有效域名（字母/数字/点/连字符），防止误填中文名
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(url)) {
      return { ok: false, error: '网址格式无效，应类似 kimi.moonshot.cn' };
    }
    const site = {
      id: 'custom_' + Date.now(),
      name, url,
      proxy: '',
      stealth: true, open: true, autoContinue: true,
      continueKeywords: ['继续生成', '继续'],
      selectors: { input: 'textarea', send: '' }
    };
    sites.push(site);
    saveSites();
    syncViews();
    push('sites-changed');
    return { ok: true, site };
  });

  ipcMain.handle('site:delete', (e, id) => {
    const site = getSite(id);
    if (!site) return { ok: false };
    sites.splice(sites.indexOf(site), 1);
    destroyView(id);
    for (const q of queue) q.siteIds = q.siteIds.filter(x => x !== id);
    saveSites(); saveQueue();
    syncViews();
    // 不做即时 clearStorageData（会卡顿）；只记录 id，退出应用时统一删除目录
    deletedSiteIds.push(id);
    push('sites-changed');
    return { ok: true, cleaned: true };
  });

  // ---------- 设置子窗口（预创建 + 关闭仅隐藏，秒开） ----------
  ipcMain.handle('settings:open', () => {
    const w = getSettingsWin();
    w.show(); w.focus();
    return { ok: true };
  });
  ipcMain.handle('settings:close', () => {
    if (settingsWin && !settingsWin.isDestroyed()) settingsWin.hide();
    return { ok: true };
  });

  // ---------- 定时子窗口 ----------
  function openSchedWin() {
    if (schedWin && !schedWin.isDestroyed()) {
      schedWin.show(); schedWin.focus();
      return;
    }
    schedWin = new BrowserWindow({
      width: 460, height: 360,
      parent: win, minimizable: false, maximizable: false, resizable: false,
      title: '定时发送', backgroundColor: '#faf9f5',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false
      }
    });
    schedWin.webContents.on('console-message', (e, level, message) => {
      console.log('[sched]', typeof message === 'string' ? message : (e && e.message) || '');
    });
    schedWin.loadFile(path.join(__dirname, 'renderer', 'schedule.html'));
    schedWin.once('ready-to-show', () => schedWin.show());
    schedWin.on('closed', () => { schedWin = null; });
  }
  ipcMain.handle('sched:open', (e, { text, siteIds }) => {
    schedDraft = { text: text || '', siteIds: siteIds || [] };
    openSchedWin();
    return { ok: true };
  });
  ipcMain.handle('sched:close', () => {
    if (schedWin && !schedWin.isDestroyed()) schedWin.close();
    return { ok: true };
  });
  ipcMain.handle('sched:draft', () => schedDraft || { text: '', siteIds: [] });
  ipcMain.handle('sched:confirm', (e, { sendAt }) => {
    if (!schedDraft || !schedDraft.text) return { ok: false, error: '无待发内容' };
    if (isNaN(sendAt) || sendAt <= Date.now()) return { ok: false, error: '时间无效' };
    queue.push({ id: queueSeq++, siteIds: schedDraft.siteIds, text: schedDraft.text, sendAt, status: 'pending' });
    saveQueue();
    push('queue-updated');
    schedDraft = null;
    if (schedWin && !schedWin.isDestroyed()) schedWin.close();
    push('sched-done', { sendAt });
    return { ok: true };
  });

  ipcMain.handle('view:reload', (e, id) => {
    const site = getSite(id);
    const v = views.get(id);
    if (!site || !v) return { ok: false };
    if (isLocked(site)) return { ok: false, error: '已开启代理锁，请先配置代理' };
    v.webContents.loadURL(siteUrl(site)).catch(() => {});
    return { ok: true };
  });

  ipcMain.handle('views:sync', (e, map) => { boundsMap = map || {}; syncViews(); return { ok: true }; });
  ipcMain.handle('views:hide', () => { hideViews(); return { ok: true }; });
  ipcMain.handle('views:show', () => { showViews(); return { ok: true }; });

  ipcMain.handle('send:now', (e, { siteIds, text }) => {
    (async () => {
      const prevClip = clipboard.readText();
      clipboard.writeText(text);
      const results = await Promise.all(siteIds.map(sid => sendToSite(getSite(sid), text)));
      setTimeout(() => { clipboard.writeText(prevClip); }, 2500);
      results.forEach(r => push('send-result', r));
      scheduleSmartRetry(results.filter(r => !r.ok), text);
      push('send-done');
    })();
    return { ok: true };
  });

  ipcMain.handle('queue:add', (e, { siteIds, text, sendAt }) => {
    queue.push({ id: queueSeq++, siteIds, text, sendAt, status: 'pending' });
    saveQueue();
    push('queue-updated');
    return { ok: true };
  });
  ipcMain.handle('queue:list', () => queue);
  ipcMain.handle('queue:cancel', (e, id) => {
    const q = queue.find(x => x.id === id);
    if (q && q.status === 'pending') { q.status = 'cancelled'; saveQueue(); push('queue-updated'); return { ok: true }; }
    return { ok: false, error: '仅能取消等待中的任务' };
  });
  ipcMain.handle('queue:delete', (e, id) => {
    queue = queue.filter(x => x.id !== id);
    saveQueue();
    push('queue-updated');
    return { ok: true };
  });

  // 失败任务重发：立即重新发送一次
  ipcMain.handle('queue:retry', (e, id) => {
    const q = queue.find(x => x.id === id);
    if (!q || q.status !== 'failed') return { ok: false, error: '仅失败任务可重发' };
    (async () => {
      q.status = 'sending';
      saveQueue(); push('queue-updated');
      const prevClip = clipboard.readText();
      clipboard.writeText(q.text);
      q.results = await Promise.all(q.siteIds.map(sid => sendToSite(getSite(sid), q.text)));
      setTimeout(() => { clipboard.writeText(prevClip); }, 2500);
      q.results.forEach(r => push('send-result', r));
      const okCount = q.results.filter(r => r && r.ok).length;
      q.status = (q.results.length > 0 && okCount === 0) ? 'failed' : 'sent';
      scheduleSmartRetry(q.results.filter(r => r && !r.ok), q.text);
      saveQueue(); push('queue-updated');
    })();
    return { ok: true };
  });

  // 失败任务重定时间：带上原文打开定时窗口（确认后生成新任务）
  ipcMain.handle('queue:resched', (e, id) => {
    const q = queue.find(x => x.id === id);
    if (!q) return { ok: false };
    schedDraft = { text: q.text, siteIds: q.siteIds.slice() };
    openSchedWin();
    return { ok: true };
  });

  ipcMain.handle('win:minimize', () => win && win.minimize());
  ipcMain.handle('win:maximize', () => {
    if (!win) return;
    if (win.isMaximized()) win.unmaximize(); else win.maximize();
  });
  ipcMain.handle('win:close', () => win && win.close());
}

// ---------- 主窗口 ----------
function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    frame: false,
    backgroundColor: '#e8eaee',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; if (!app.quitting) app.quit(); });
}

app.whenReady().then(() => {
  registerIpc();
  createWindow();
  setInterval(processQueue, 1000);
  setInterval(watchContinue, CONTINUE_INTERVAL);
  // 预热设置窗口（隐藏加载），点开秒显示
  setTimeout(() => { try { getSettingsWin(); } catch (e) {} }, 1500);
});

// 关闭主窗口时直接退出（隐藏的设置窗口不阻塞退出）
app.on('before-quit', () => { app.quitting = true; });

app.on('window-all-closed', () => {
  saveQueue();
  app.quit();
});

// 退出时删除已移除站点的用户数据目录，避免残留累积
app.on('will-quit', () => {
  if (!deletedSiteIds.length) return;
  const dir = path.join(app.getPath('userData'), 'Partitions');
  try {
    for (const name of fs.readdirSync(dir)) {
      if (deletedSiteIds.some(id => name.indexOf(id) !== -1)) {
        try { fs.rmSync(path.join(dir, name), { recursive: true, force: true }); } catch (e) {}
      }
    }
  } catch (e) {}
});
