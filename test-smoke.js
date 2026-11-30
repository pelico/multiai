// 冒烟测试：主进程纯逻辑函数的正确性验证（无需启动 Electron）
const assert = require('assert');
const fs = require('fs');
const path = require('path');

let pass = 0, fail = 0;
function T(name, fn) {
  try { fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + '  → ' + e.message); }
}

// ===== 1. 复制自主进程的 computeResetTs =====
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

console.log('[1] computeResetTs 限额时间解析');
T('解析 "returns at 1:20 AM"（已过的凌晨时间 → 明天）', () => {
  const ts = computeResetTs('returns at 1:20 AM');
  assert.ok(ts > Date.now());
  const d = new Date(ts);
  assert.strictEqual(d.getHours(), 1);
  assert.strictEqual(d.getMinutes(), 20);
});
T('解析 "Resets at 11:45 PM"（今晚 → 未来时间）', () => {
  const ts = computeResetTs('Resets at 11:45 PM');
  assert.ok(ts > Date.now());
  assert.strictEqual(new Date(ts).getHours(), 23);
});
T('解析中午 12:30 PM（不+12）', () => {
  const ts = computeResetTs('until 12:30 PM');
  assert.strictEqual(new Date(ts).getHours(), 12);
});
T('午夜 12:00 AM（归零到 0 点）', () => {
  const ts = computeResetTs('resets at 12:00 AM');
  assert.strictEqual(new Date(ts).getHours(), 0);
});
T('无时间文本 → null', () => {
  assert.strictEqual(computeResetTs('out of free messages'), null);
  assert.strictEqual(computeResetTs(''), null);
});

// ===== 2. 复制自主进程的代理规则规范化 =====
function normalizeProxy(p) {
  p = (p || '').trim();
  if (!p) return null;
  let rules = p;
  const m = p.match(/^(https?|socks[45]?):\/\/(.+)$/i);
  if (m) {
    const scheme = m[1].toLowerCase();
    rules = scheme.startsWith('socks') ? scheme + '=' + m[2] : m[2];
  }
  return { mode: 'fixed_servers', proxyRules: rules };
}

console.log('[2] 代理规则规范化');
T('http://host:port → host:port', () => {
  assert.deepStrictEqual(normalizeProxy('http://192.168.1.1:7890'),
    { mode: 'fixed_servers', proxyRules: '192.168.1.1:7890' });
});
T('https://host:port → host:port', () => {
  assert.deepStrictEqual(normalizeProxy('https://127.0.0.1:7893'),
    { mode: 'fixed_servers', proxyRules: '127.0.0.1:7893' });
});
T('socks5://host:port → socks5=host:port', () => {
  assert.deepStrictEqual(normalizeProxy('socks5://127.0.0.1:1080'),
    { mode: 'fixed_servers', proxyRules: 'socks5=127.0.0.1:1080' });
});
T('裸 host:port 原样保留', () => {
  assert.deepStrictEqual(normalizeProxy('10.0.0.1:8080'),
    { mode: 'fixed_servers', proxyRules: '10.0.0.1:8080' });
});
T('空代理 → 系统代理模式', () => {
  assert.strictEqual(normalizeProxy(''), null);
  assert.strictEqual(normalizeProxy('   '), null);
});

// ===== 3. 复制自主进程的黑名单锁判定 =====
function isLocked(site, blacklist) {
  if ((site.proxy || '').trim()) return false;
  const u = String(site.url || '').toLowerCase();
  return (blacklist || []).some(k => {
    const kw = String(k || '').trim().toLowerCase();
    return kw && u.includes(kw);
  });
}

console.log('[3] 代理黑名单锁判定');
const BL = ['claude', 'google', 'grok'];
T('claude.ai 无代理 → 锁定', () => assert.strictEqual(isLocked({ url: 'claude.ai', proxy: '' }, BL), true));
T('aistudio.google.com 无代理 → 锁定', () => assert.strictEqual(isLocked({ url: 'aistudio.google.com/prompts/new_chat', proxy: '' }, BL), true));
T('claude.ai 已配代理 → 放行（不锁定）', () => assert.strictEqual(isLocked({ url: 'claude.ai', proxy: 'http://127.0.0.1:7890' }, BL), false));
T('www.tongyi.com 无代理 → 不锁', () => assert.strictEqual(isLocked({ url: 'www.tongyi.com', proxy: '' }, BL), false));
T('大小写不敏感（Claude.AI）', () => assert.strictEqual(isLocked({ url: 'Claude.AI', proxy: '' }, ['CLAUDE']), true));
T('空黑名单 → 永不锁', () => assert.strictEqual(isLocked({ url: 'claude.ai', proxy: '' }, []), false));

// ===== 4. 复制自主进程的加站点 URL 校验 =====
function validUrl(url) {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?(\/\S*)?$/i.test(url);
}

console.log('[4] 添加站点 URL 校验');
T('正常域名 kimi.moonshot.cn → 通过', () => assert.ok(validUrl('kimi.moonshot.cn')));
T('带路径 aistudio.google.com/prompts/new_chat → 通过', () => assert.ok(validUrl('aistudio.google.com/prompts/new_chat')));
T('中文名"飞飞飞" → 拒绝', () => assert.ok(!validUrl('飞飞飞')));
T('纯中文乱填 → 拒绝', () => assert.ok(!validUrl('智谱清言官网')));
T('无点的字符串 → 拒绝', () => assert.ok(!validUrl('localhost')));
T('带端口 chatglm.cn:8080 → 通过', () => assert.ok(validUrl('chatglm.cn:8080')));

// ===== 5. 发送回检正则 =====
console.log('[5] 发送失败/限额文案识别');
const RE_FAIL = /Failed to send|发送失败|Message failed/i;
const RE_LIMIT = /out of (free )?messages|hit your limit|Paused: Your free usage|usage limit|用量上限|额度已用|达到用量/i;
const RE_RESET = /(?:returns|resets|until)[^0-9\n]{0,20}\d{1,2}:\d{2}\s*(AM|PM)?/i;
T('识别 "Failed to send"', () => assert.ok(RE_FAIL.test('Failed to send. Please try again')));
T('识别 "发送失败"', () => assert.ok(RE_FAIL.test('发送失败，请重试')));
T('识别 "Paused: Your free usage"', () => assert.ok(RE_LIMIT.test('Paused: Your free usage will resume')));
T('识别中文 "用量上限"', () => assert.ok(RE_LIMIT.test('已达用量上限')));
T('从 "returns at 1:20 AM" 提取时间', () => {
  const m = 'Claude usage limit reached. Returns at 1:20 AM'.match(RE_RESET);
  assert.ok(m && /\d{1,2}:\d{2}/.test(m[0]));
});
T('普通成功消息不误报', () => {
  assert.ok(!RE_FAIL.test('消息已发送'));
  assert.ok(!RE_LIMIT.test('有什么可以帮您？'));
});

// ===== 6. 配置文件完整性 =====
console.log('[6] 配置文件完整性');
const DIR = __dirname;
T('sites.json 是合法数组且每项含必填字段', () => {
  const sites = JSON.parse(fs.readFileSync(path.join(DIR, 'sites.json'), 'utf8'));
  assert.ok(Array.isArray(sites) && sites.length >= 3);
  for (const s of sites) {
    assert.ok(s.id && s.name && s.url, '站点缺 id/name/url: ' + JSON.stringify(s));
    assert.ok(typeof s.stealth === 'boolean' && typeof s.open === 'boolean');
  }
});
T('config.json 含 proxyBlacklist 数组', () => {
  const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
  assert.ok(Array.isArray(cfg.proxyBlacklist));
});
T('queue.json 是合法数组', () => {
  const q = JSON.parse(fs.readFileSync(path.join(DIR, 'queue.json'), 'utf8'));
  assert.ok(Array.isArray(q));
  for (const item of q) assert.ok(item.id && Array.isArray(item.siteIds) && typeof item.sendAt === 'number');
});
T('preload.js 暴露的 API 与 main.js 注册的 IPC 通道一一对应', () => {
  const preload = fs.readFileSync(path.join(DIR, 'preload.js'), 'utf8');
  const main = fs.readFileSync(path.join(DIR, 'main.js'), 'utf8');
  const channels = [...preload.matchAll(/ipcRenderer\.invoke\('([^']+?)'/g)].map(m => m[1]);
  for (const ch of channels) {
    assert.ok(main.includes(`'${ch}'`), 'IPC 通道未注册: ' + ch);
  }
  assert.ok(channels.length >= 20, '通道数量异常: ' + channels.length);
});

console.log('\n==============================');
console.log(`冒烟测试结果: ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
