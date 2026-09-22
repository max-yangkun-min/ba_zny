# Blade Browser Extension

## Release Configuration

BA releases stamp the packaged manifest automatically. Chrome displays the full BA version
through `version_name`, for example `2610.0.0-beta.89`. The numeric `version` uses the same
three-part base plus a fourth part: beta N = N (0–32767), rc N = 32768 + N (0–32766),
stable = 65535. This preserves beta < rc < stable within a base; an out-of-range release
fails packaging instead of truncating or reusing an extension version. Source checkouts
keep their development version until packaged.

The release workflow transfers the stamped manifest alongside the built `dist` to both
image jobs. `/api/browser/extension.zip` therefore includes the stamped version. Previously
published packages, including BA beta.88, are unchanged. To stamp a local package explicitly:

```bash
node scripts/stamp-browser-extension-version.mjs /path/to/package/manifest.json 2610.0.0-beta.89
```

Release packaging may replace `config.js` before zipping the extension:

```js
export const DEFAULT_BA_URL = "https://ba.example.com";
export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";
export const FEATURE_FLAGS = {
  sidePanel: true,
  oauthLogin: true,
  popupFallback: true,
};
```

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

`manifest.json` points to `dist/sidepanel.react.html`, so the build step is required before manual loading. The legacy `sidepanel.html` remains in the directory only as a fallback/debug surface.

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
