// 站点页面前置伪装脚本：让 Electron 的 Chromium 指纹更接近标准 Chrome
// 注意：必须 contextIsolation=false 页面才能读到伪装；sandbox=true 保证页面拿不到 Node
(function () {
  try {
    var ua = navigator.userAgent;
    var m = ua.match(/Chrome\/(\d+)/);
    var mv = m ? m[1] : '130';
    var brands = [
      { brand: 'Not?A_Brand', version: '24' },
      { brand: 'Chromium', version: mv },
      { brand: 'Google Chrome', version: mv }
    ];
    if (navigator.userAgentData) {
      Object.defineProperty(Navigator.prototype, 'userAgentData', {
        configurable: true,
        get: function () {
          return {
            brands: brands,
            mobile: /Mobi|Android/i.test(ua),
            getHighEntropyValues: function () {
              return Promise.resolve({
                architecture: 'x86',
                bitness: '64',
                model: '',
                mobile: false,
                platform: 'Windows',
                platformVersion: '10.0.0',
                uaFullVersion: mv + '.0.0.0',
                fullVersionList: brands
              });
            },
            toJSON: function () { return { brands: brands, mobile: false }; }
          };
        }
      });
    }

    // 关键：Electron 的 navigator.plugins 是空的，桌面 Chrome 至少有 5 个 PDF 相关插件
    // plugins.length === 0 是最常见的机器人检测点
    function FakePlugin(name, desc, filename, mimes) {
      this.name = name; this.description = desc; this.filename = filename;
      this.length = mimes.length;
      for (var i = 0; i < mimes.length; i++) {
        this[i] = { type: mimes[i], suffixes: mimes[i].split('/')[1], description: desc };
      }
      this.item = function (i) { return this[i] || null; };
      this.namedItem = function (n) {
        for (var k = 0; k < this.length; k++) if (this[k].type === n) return this[k];
        return null;
      };
    }
    var pdfDesc = 'Portable Document Format';
    var internalDesc = '';
    var fakePlugins = [
      new FakePlugin('PDF Viewer', pdfDesc, 'internal-pdf-viewer', ['application/pdf']),
      new FakePlugin('Chrome PDF Viewer', pdfDesc, 'internal-pdf-viewer', ['application/pdf']),
      new FakePlugin('Chromium PDF Viewer', pdfDesc, 'internal-pdf-viewer', ['application/pdf']),
      new FakePlugin('Microsoft Edge PDF Viewer', pdfDesc, 'internal-pdf-viewer', ['application/pdf']),
      new FakePlugin('WebKit built-in PDF', pdfDesc, 'internal-pdf-viewer', ['application/pdf'])
    ];
    var fakeMimeTypes = fakePlugins.map(function (p) { return p[0]; });
    Object.defineProperty(navigator, 'plugins', {
      configurable: true,
      get: function () {
        var arr = fakePlugins;
        arr.item = function (i) { return arr[i] || null; };
        arr.namedItem = function (n) {
          for (var i = 0; i < arr.length; i++) if (arr[i].name === n) return arr[i];
          return null;
        };
        arr.refresh = function () {};
        return arr;
      }
    });
    Object.defineProperty(navigator, 'mimeTypes', {
      configurable: true,
      get: function () {
        var arr = fakeMimeTypes;
        arr.item = function (i) { return arr[i] || null; };
        arr.namedItem = function (n) {
          for (var i = 0; i < arr.length; i++) if (arr[i].type === n) return arr[i];
          return null;
        };
        return arr;
      }
    });

    // window.chrome：与真实 Chrome 对齐 —— 有 app/csi/loadTimes，无 runtime（无扩展时）
    if (!window.chrome) {
      window.chrome = {
        app: {
          isInstalled: false,
          InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
          RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
          getDetails: function () {},
          installState: function () { return 'not_installed'; }
        },
        csi: function () { return {}; },
        loadTimes: function () { return {}; }
      };
    }
  } catch (e) {}
})();
