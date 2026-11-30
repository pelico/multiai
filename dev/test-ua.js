// 指纹诊断脚本：本地 HTTP 回显服务 + Electron 加载，输出网络层与 JS 层指纹实况
const { app, BrowserWindow, session } = require('electron');
const http = require('http');
const path = require('path');

app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

app.whenReady().then(async () => {
  // 与主应用一致的 UA 清洗
  app.userAgentFallback = app.userAgentFallback.replace(/\s?Electron\/[\d.]+/i, '');

  const server = http.createServer((req, res) => {
    console.log('[NET] UA =', req.headers['user-agent']);
    console.log('[NET] Sec-CH-UA =', req.headers['sec-ch-ua'] || '(缺失)');
    console.log('[NET] Sec-CH-UA-Mobile =', req.headers['sec-ch-ua-mobile'] || '(缺失)');
    console.log('[NET] Sec-CH-UA-Platform =', req.headers['sec-ch-ua-platform'] || '(缺失)');
    res.end('<html><body>ok<script>' +
      'console.log(JSON.stringify({ua:navigator.userAgent,' +
      'brands:navigator.userAgentData?navigator.userAgentData.brands.map(function(b){return b.brand}):null,' +
      'plugins:navigator.plugins.length,webdriver:navigator.webdriver,' +
      'process:typeof process,require:typeof require,module:typeof module,Buffer:typeof Buffer,' +
      'chromeObj:!!window.chrome,languages:navigator.languages.length}));' +
      '</script></body></html>');
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const ses = session.fromPartition('persist:diagnose');
  const ua = app.userAgentFallback;
  const m = ua.match(/Chrome\/(\d+)/);
  const mv = m ? m[1] : '130';

  ses.setUserAgent(ua);
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    const h = d.requestHeaders;
    h['User-Agent'] = ua;
    h['Sec-CH-UA'] = '"Not?A_Brand";v="24", "Chromium";v="' + mv + '", "Google Chrome";v="' + mv + '"';
    h['Sec-CH-UA-Mobile'] = '?0';
    h['Sec-CH-UA-Platform'] = '"Windows"';
    cb({ requestHeaders: h });
  });

  const w = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'persist:diagnose',
      contextIsolation: false,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'site-preload.js')
    }
  });
  w.webContents.on('console-message', (e, level, message) => {
    if (message && message.indexOf('{') === 0) {
      console.log('[PAGE]', message);
      app.quit();
    }
  });
  await w.loadURL('http://127.0.0.1:' + port + '/');
  setTimeout(() => app.quit(), 3000);
});
