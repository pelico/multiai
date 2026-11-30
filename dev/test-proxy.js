// 代理诊断 v3：用 onErrorOccurred 抓详细网络错误
const { app, BrowserWindow, session } = require('electron');
app.commandLine.appendSwitch('ignore-certificate-errors');

const P = '192.168.123.11:7893';

async function testCase(name, partition, proxyConfig, url) {
  const ses = session.fromPartition('persist:' + partition);
  ses.webRequest.onErrorOccurred((d) => {
    console.log(`  [${name}·ERR] ${d.error} url=${d.url.slice(0, 60)} ip=${d.ip || '?'}`);
  });
  ses.webRequest.onCompleted((d) => {
    if (d.statusCode >= 300 || d.statusCode === 0) {
      console.log(`  [${name}·完成] status=${d.statusCode} ${d.url.slice(0, 60)}`);
    }
  });
  try { await ses.setProxy(proxyConfig); } catch (e) { console.log(`[${name}] setProxy异常: ${e.message}`); }
  const w = new BrowserWindow({ show: false, webPreferences: { partition: 'persist:' + partition } });
  const start = Date.now();
  try {
    await Promise.race([
      w.loadURL(url),
      new Promise((res, rej) => setTimeout(() => rej(new Error('超时(20s)')), 20000))
    ]);
    console.log(`[${name}] ✓ 成功 (${Date.now() - start}ms)`);
  } catch (e) {
    console.log(`[${name}] ✗ 失败(${Date.now() - start}ms): ${String(e.message || e).slice(0, 100)}`);
  }
  w.destroy();
}

app.whenReady().then(async () => {
  await testCase('G.代理→google', 'g3', { mode: 'fixed_servers', proxyRules: P }, 'https://www.google.com/generate_204');
  await testCase('H.代理→claude', 'h3', { mode: 'fixed_servers', proxyRules: P }, 'https://claude.ai');
  await testCase('I.代理→deepseek', 'i3', { mode: 'fixed_servers', proxyRules: P }, 'https://chat.deepseek.com');
  app.quit();
});
