# 多AI对比

一个基于 Electron 的桌面多窗格 AI 对比聊天工具：一个窗口里平铺多个 AI 网站，一个问题同时发给多个 AI，方便对比回答。

## 运行

```bash
npm install
npm start
```

## 打包 Windows exe

```bash
npm run pack
# 产物在 dist/ 目录
```

## 使用

1. 打开应用后点「⚙ 设置」添加要用的 AI 网站（DeepSeek、豆包、通义千问、Claude 等），登录后即可使用；
2. 在窗格标题栏勾选要参与发送的站点；
3. 底部输入问题，`Ctrl+Enter` 同步发送到所有勾选的站点；
4. 也可以点「定时发送」把问题排入队列，到点自动发送；
5. 部分站点可能需要配置代理才能访问，在设置里对应站点填上代理地址即可。

首次使用请把 `sites.example.json` / `config.example.json` 复制为 `sites.json` / `config.json` 后按需修改（也可以直接在应用设置界面里添加站点）。

## 测试

```bash
npm test
```

## 说明

- 登录数据保存在本机 `%APPDATA%/multi-agent-chat`，不会上传。
- 本工具仅为个人效率工具，模拟真人键鼠操作，请遵守各网站的使用条款，合理控制使用频率。
