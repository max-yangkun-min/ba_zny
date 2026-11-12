# Blade Browser Extension

## Release Configuration

Release packaging stamps `manifest.json` from the BA release version. Chrome needs a numeric
version with the same ordering as beta, RC and stable releases; `version_name` preserves the
human-readable BA version. The conversion and range checks have one source:
[stamp-browser-extension-version.mjs](../scripts/stamp-browser-extension-version.mjs).

To stamp a local package explicitly:

```bash
node scripts/stamp-browser-extension-version.mjs /path/to/package/manifest.json 2610.0.0-beta.89
```

Release packaging may replace [config.js](config.js) before zipping the extension.
Configuration keys and defaults are defined in that file.

For private enterprise distribution with a fixed Chrome extension id, configure the BA server with:

```bash
BROWSER_EXTENSION_OAUTH_CLIENT_ID=blade-browser-extension
BROWSER_EXTENSION_OAUTH_REDIRECT_URI=https://aefdpgacpebhgpiblmojjimekgfhajdg.chromiumapp.org/ba
```

The packaged `manifest.json` includes a stable public key, so manually loaded and release-zipped
extensions use the same Chrome extension id. The server uses the redirect URI above by default;
set `BROWSER_EXTENSION_OAUTH_REDIRECT_URI` only when distributing a different signed extension.

`/api/browser/extension.zip` packages this directory at request time. In release images the directory is expected at `/app/browser-extension`; local development falls back to the repo `browser-extension/` directory.

## Install

### Local development

1. Build the React side panel:

   ```bash
   pnpm --dir web --filter @blade/browser-extension build
   ```

2. Open `chrome://extensions`, enable Developer mode, and load this directory:

   ```text
   C:\work\blade agent\blade-agent\browser-extension
   ```

3. Click the extension icon to open the side panel and sign in to BA.

`manifest.json` points to `dist/sidepanel.react.html`, so the build step is required before manual loading.

### Release package

1. Build the React side panel before zipping the extension.
2. Download `extension.zip` from BA or package this directory with the generated `dist/` files included.
3. Unzip it.
4. Open `chrome://extensions`, enable Developer mode, and load the unzipped `blade-browser-extension` directory.

## Page overlay

The page entry stays collapsed until clicked. Drag it to either edge; drag the panel or
confirmation card by its header. Positions are saved in extension-local storage and constrained
to the viewport. Focus the entry/header and use arrow keys to move it. Escape collapses the
ordinary panel; confirmation cards still require an explicit answer or cancellation.
The full assistant opens in the browser side panel.

For interaction regression tests, install the web workspace dependencies and Chromium
(`pnpm --dir web --filter @agent/e2e-sdk exec playwright install chromium`), build the extension,
then run from the repository root:

```bash
node --test browser-extension/tests/*.test.mjs
```

The browser test uses real Chromium layout, mouse and touch input with mocked extension
storage and backend messages; it does not require a BA login or run agent tasks.

## 输入协议

侧栏和网页内助手统一通过 SDK `AgentSession.send` 提交输入，包含 requestId 和持久接收回执。网页、资料及浏览器操作说明绑定到原输入；人工接管只中止本地发送等待，BA 的停止和队列控制仍按原会话处理。

点击“助手继续”会提交一条可在实时与历史中看到的输入“继续之前未完成的任务”，并携带点击时关联的页面资料。原生问题回答携带原 tool_call_id，既不改成普通继续，也不重新读取页面替换问题来源。

旧扩展的 `/api/browser-extension/sessions/{id}/send` 入口已删除，需升级扩展。会话列表、停止和队列继续控制仍保留。旧 SDK 的 `chat:send` 服务端协议按既有兼容约定保留；新版扩展不使用它。
