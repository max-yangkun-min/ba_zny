import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

const extensionDir = path.resolve("browser-extension");
const manifest = JSON.parse(
  await readFile(path.join(extensionDir, "manifest.json"), "utf8"),
);
const background = await readFile(path.join(extensionDir, "background.js"), "utf8");
const visualIndicator = await readFile(path.join(extensionDir, "visual-indicator.js"), "utf8");
// background.js 模块化后，部分能力迁到 src/bg/*.js。合并源码用于"能力仍存在于 SW 体系"的断言。
const bgDir = path.join(extensionDir, "src/bg");
let backgroundModules = background;
if (existsSync(bgDir)) {
  const bgFiles = await readdir(bgDir, { recursive: true });
  for (const f of bgFiles) {
    if (f.endsWith(".js")) {
      backgroundModules += "\n" + (await readFile(path.join(bgDir, f), "utf8"));
    }
  }
}
const accessibilityTree = await readFile(path.join(extensionDir, "accessibility-tree.js"), "utf8");
const logoutFromBABody = background.match(/async function logoutFromBA\(\) \{[\s\S]*?\n\}/)?.[0] ?? "";
const configJs = await readFile(path.join(extensionDir, "config.js"), "utf8");
const sidepanelHtml = await readFile(path.join(extensionDir, "sidepanel.html"), "utf8");
const sidepanelJs = await readFile(path.join(extensionDir, "sidepanel.js"), "utf8");
const sidepanelCss = await readFile(path.join(extensionDir, "sidepanel.css"), "utf8");
const sidepanelReactTsx = existsSync(path.join(extensionDir, "src/sidepanel/SidePanelApp.tsx"))
  ? await readFile(path.join(extensionDir, "src/sidepanel/SidePanelApp.tsx"), "utf8")
  : "";
const sidepanelChatAdapterTs = existsSync(path.join(extensionDir, "src/sidepanel/extension-chat-adapter.ts"))
  ? await readFile(path.join(extensionDir, "src/sidepanel/extension-chat-adapter.ts"), "utf8")
  : "";
const sidepanelMainTsx = existsSync(path.join(extensionDir, "src/sidepanel/main.tsx"))
  ? await readFile(path.join(extensionDir, "src/sidepanel/main.tsx"), "utf8")
  : "";
const extensionPackageJson = existsSync(path.join(extensionDir, "package.json"))
  ? JSON.parse(await readFile(path.join(extensionDir, "package.json"), "utf8"))
  : null;
const extensionViteConfig = existsSync(path.join(extensionDir, "vite.config.ts"))
  ? await readFile(path.join(extensionDir, "vite.config.ts"), "utf8")
  : "";
const builtReactSidepanelHtml = existsSync(path.join(extensionDir, "dist/sidepanel.react.html"))
  ? await readFile(path.join(extensionDir, "dist/sidepanel.react.html"), "utf8")
  : "";
const builtReactSidepanelCssPath = builtReactSidepanelHtml.match(/href="\.\/([^"]+\.css)"/)?.[1] ?? "";
const builtReactSidepanelCss = builtReactSidepanelCssPath && existsSync(path.join(extensionDir, "dist", builtReactSidepanelCssPath))
  ? await readFile(path.join(extensionDir, "dist", builtReactSidepanelCssPath), "utf8")
  : "";
const baClientJs = existsSync(path.join(extensionDir, "ba-client.js"))
  ? await readFile(path.join(extensionDir, "ba-client.js"), "utf8")
  : "";
const extensionReadme = existsSync(path.join(extensionDir, "README.md"))
  ? await readFile(path.join(extensionDir, "README.md"), "utf8")
  : "";
const appPy = await readFile(
  path.resolve("server/src/blade_agent/server/app.py"),
  "utf8",
);
const browserRoutesPy = await readFile(
  path.resolve("server/src/blade_agent/server/browser/routes.py"),
  "utf8",
);
const extensionChatPy = existsSync(path.resolve("server/src/blade_agent/server/routes/extension_chat.py"))
  ? await readFile(path.resolve("server/src/blade_agent/server/routes/extension_chat.py"), "utf8")
  : "";
const extensionAuthPy = existsSync(path.resolve("server/src/blade_agent/server/routes/extension_auth.py"))
  ? await readFile(path.resolve("server/src/blade_agent/server/routes/extension_auth.py"), "utf8")
  : "";
const appImageReleaseWorkflow = existsSync(path.resolve(".github/workflows/app-image-release.yml"))
  ? await readFile(path.resolve(".github/workflows/app-image-release.yml"), "utf8")
  : "";

function chromeExtensionIdFromKey(key) {
  const digest = createHash("sha256").update(Buffer.from(key, "base64")).digest();
  return Array.from(digest.subarray(0, 16), (byte) =>
    `${String.fromCharCode(97 + (byte >> 4))}${String.fromCharCode(97 + (byte & 0xf))}`
  ).join("");
}

assert.ok(
  manifest.permissions.includes("sidePanel"),
  "manifest should request the sidePanel permission",
);
assert.ok(
  manifest.permissions.includes("identity"),
  "manifest should request the identity permission for BA login",
);
assert.equal(
  manifest.side_panel?.default_path,
  "dist/sidepanel.react.html",
  "manifest should point the default side panel to the locally bundled React sidepanel",
);
assert.ok(
  typeof manifest.key === "string" && manifest.key.length > 100,
  "manifest should define a stable public key so unpacked installs keep the same extension id",
);
assert.equal(
  chromeExtensionIdFromKey(manifest.key),
  "aefdpgacpebhgpiblmojjimekgfhajdg",
  "manifest key should produce the same stable Chrome extension id as the server default",
);
assert.ok(
  existsSync(path.join(extensionDir, "sidepanel.html")),
  "sidepanel.html should exist",
);
assert.ok(
  existsSync(path.join(extensionDir, "sidepanel.js")),
  "sidepanel.js should exist",
);
assert.ok(
  existsSync(path.join(extensionDir, "sidepanel.css")),
  "sidepanel.css should exist",
);
assert.match(
  background,
  /chrome\.sidePanel\.setPanelBehavior/,
  "background should open the side panel when the action icon is clicked",
);
assert.match(
  background,
  /groupAssistantContexts/,
  "background should maintain group-level temporary assistant contexts",
);
assert.match(
  background,
  /chrome\.storage\.session\.set\(\{\s*groupAssistantContexts,\s*tabToAssistantGroup/s,
  "background should persist group assistant contexts in chrome.storage.session",
);
assert.match(
  background,
  /chrome\.action\.onClicked\.addListener[\s\S]*const contextPromise = ensureGroupAssistantContext\(tab\)[\s\S]*const openPromise = chrome\.sidePanel\?\.open[\s\S]*const optionsPromise = chrome\.sidePanel\?\.setOptions/s,
  "clicking the extension action should start tab context binding, side panel opening, and tab-scoped options independently",
);
assert.doesNotMatch(
  background,
  /chrome\.action\.onClicked\.addListener[\s\S]{0,1200}await chrome\.sidePanel\.open[\s\S]{0,1200}await ensureGroupAssistantContext|chrome\.action\.onClicked\.addListener[\s\S]{0,1200}await chrome\.sidePanel\.setOptions[\s\S]{0,1200}await ensureGroupAssistantContext/s,
  "side panel open/options failures must not block the group assistant context binding",
);
assert.match(
  background,
  /ensureGroupAssistantContext[\s\S]*ensureTabGroup[\s\S]*showStaticIndicator/s,
  "opening the assistant should immediately reuse the existing Blade tab group and page connection indicator",
);
assert.doesNotMatch(
  background,
  /ensureGroupAssistantContext[\s\S]{0,400}createBrowserExtensionSession|ensureGroupAssistantContext[\s\S]{0,400}\/api\/sessions/,
  "opening the assistant must not create a BA session before the first user message",
);
assert.ok(
  existsSync(path.join(extensionDir, "config.js")),
  "config.js should provide the packaged default BA URL",
);
assert.match(
  configJs,
  /EXTENSION_AUTH_CLIENT_ID/,
  "config.js should provide the packaged extension OAuth client id",
);
assert.match(
  configJs,
  /FEATURE_FLAGS/,
  "config.js should provide enterprise feature flags",
);
assert.match(
  background,
  /DEFAULT_BA_URL/,
  "background should use DEFAULT_BA_URL when the user has not configured a server URL",
);
assert.match(
  sidepanelHtml,
  /id="server-url-input"/,
  "sidepanel should expose a server URL setting input",
);
assert.match(
  sidepanelJs,
  /sidepanel:setServerUrl/,
  "sidepanel should save server URL changes through the background",
);
assert.doesNotMatch(
  sidepanelCss,
  /\.composer button\s*{\s*\.settings-row button/s,
  "sidepanel CSS should not contain nested selector fragments",
);
assert.match(
  sidepanelHtml,
  /id="login-button"/,
  "sidepanel should expose a BA login button",
);
assert.doesNotMatch(
  `${sidepanelHtml}\n${sidepanelJs}\n${baClientJs}\n${background}\n${sidepanelChatAdapterTs}`,
  /登录 BA|已登录 BA|BA 地址|请先登录 BA|告诉 BA|让 BA|BA 授权|BA 请求|BA 使用|BA 对话|BA session/,
  "browser extension user-facing copy should say Blade Agent instead of BA",
);
assert.match(
  sidepanelHtml,
  /id="logout-button"/,
  "sidepanel should expose a logout button",
);
assert.match(
  sidepanelJs,
  /sidepanel:login/,
  "sidepanel should request login through the background",
);
assert.match(
  sidepanelJs,
  /sidepanel:logout/,
  "sidepanel should request logout through the background",
);
assert.match(
  backgroundModules,
  /chrome\.identity\.launchWebAuthFlow/,
  "background should use Chrome identity web auth flow for BA login",
);
assert.match(
  background,
  /\/api\/auth\/extension\/token/,
  "background should exchange authorization codes for extension tokens",
);
assert.match(
  extensionAuthPy,
  /HTMLResponse/,
  "extension authorization should render a BA confirmation page before issuing a code",
);
assert.match(
  extensionAuthPy,
  /Blade Agent[\s\S]*连接浏览器助手/,
  "extension authorization confirmation page should use Blade Agent branding and clear access copy",
);
assert.match(
  extensionAuthPy,
  /_authorization_confirmations[\s\S]*confirmation_code[\s\S]*_consume_confirmation[\s\S]*Authorization confirmation is required/s,
  "extension authorization should require a server-side confirmation code before issuing an auth code",
);
assert.match(
  extensionAuthPy,
  /_extension_auth_from_bearer[\s\S]*authorization[\s\S]*bearer[\s\S]*resolve_api_key_user/s,
  "extension token refresh should require an existing extension bearer token instead of browser cookie auth",
);
assert.doesNotMatch(
  extensionAuthPy,
  /async def refresh_extension_token[\s\S]{0,240}authenticate_request/s,
  "extension refresh should not mint extension tokens from the normal browser login cookie",
);
assert.match(
  extensionAuthPy,
  /Browser extension redirect URI is not configured[\s\S]*redirect_uri not in configured/s,
  "extension authorization should keep an exact redirect URI allowlist instead of accepting arbitrary extensions",
);
assert.match(
  extensionAuthPy,
  /DEFAULT_EXTENSION_ID = "aefdpgacpebhgpiblmojjimekgfhajdg"[\s\S]*DEFAULT_EXTENSION_REDIRECT_URI/s,
  "extension authorization should provide a stable default redirect URI for the packaged extension id",
);
assert.doesNotMatch(
  extensionAuthPy,
  /访问 BA|BA 历史|当前标签页/,
  "extension authorization confirmation page should not use the BA abbreviation in user-facing copy",
);
assert.match(
  extensionAuthPy,
  /阅读当前网页[\s\S]*操作当前网页[\s\S]*提交或删除前会先问你[\s\S]*保存对话记录/s,
  "extension authorization confirmation page should explain what the browser assistant can do",
);
assert.match(
  extensionAuthPy,
  /不会读取全部浏览器历史[\s\S]*不会在未打开助手的网页上自动操作/s,
  "extension authorization confirmation page should explain the browser assistant permission boundary",
);
assert.match(
  background,
  /sidepanel:refreshAuth/,
  "background should support refreshing persisted extension auth",
);
assert.ok(
  existsSync(path.join(extensionDir, "ba-client.js")),
  "browser extension should include an extension-safe BA client",
);
assert.match(
  sidepanelHtml,
  /<script type="module" src="sidepanel\.js"><\/script>/,
  "sidepanel should load as a module so it can use the extension-safe BA client",
);
assert.match(
  baClientJs,
  /TokenProvider/,
  "extension-safe BA client should define a TokenProvider boundary",
);
assert.match(
  baClientJs,
  /Authorization.*Bearer/s,
  "extension-safe BA client should inject bearer tokens into BA API calls",
);
assert.match(
  background,
  /sidepanel:getAuthToken/,
  "background should expose a sidepanel-only token provider message",
);
assert.match(
  appPy,
  /extension_auth\.router/,
  "server app should register extension auth routes",
);
assert.match(
  appPy,
  /extension_chat\.router/,
  "server app should register extension chat routes",
);
assert.match(
  extensionChatPy,
  /engine\.chat/,
  "extension chat route should reuse the BA engine chat path",
);
assert.match(
  extensionChatPy,
  /create_socket_bridge/,
  "extension chat route should reuse the BA SocketBridge projection path",
);
assert.match(
  extensionChatPy,
  /system:error[\s\S]*chat:end/,
  "extension chat route should emit the standard BA error/end events on failure",
);
assert.match(
  baClientJs,
  /createBrowserExtensionSession/,
  "extension-safe BA client should create browser extension sessions",
);
assert.match(
  baClientJs,
  /BLADE_SESSION_SOURCE.*browser_extension/s,
  "extension-safe BA client should mark sessions as browser_extension source",
);
assert.match(
  baClientJs,
  /upset_extra_info/,
  "extension-safe BA client should persist browser extension session metadata for history listing",
);
assert.match(
  sidepanelJs,
  /baClient\.chat\.send/,
  "sidepanel should send messages through the BA client",
);
assert.doesNotMatch(
  sidepanelJs,
  /Boolean\(state\?\.hasAuth \|\| state\?\.hasApiKey\)/,
  "sidepanel login state should not treat legacy apiKey as OAuth login",
);
assert.match(
  sidepanelJs,
  /renderToolSummary/,
  "sidepanel should render compact tool summaries instead of raw tool JSON",
);
assert.match(
  sidepanelReactTsx,
  /(?:@blade-hq\/agent-kit\/chat|#blade-agent-ui\/components\/chat)[\s\S]*ChatView|ChatView[\s\S]*(?:@blade-hq\/agent-kit\/chat|#blade-agent-ui\/components\/chat)/,
  "sidepanel React shell should reuse the BA agent-kit ChatView instead of owning a separate chat surface",
);
assert.match(
  extensionPackageJson?.scripts?.build ?? "",
  /vite build/,
  "browser extension should have a Vite build that bundles the React sidepanel locally",
);
assert.ok(
  extensionPackageJson?.dependencies?.["@blade-hq/agent-kit"] === "workspace:*" ||
    /["']#blade-agent-ui["']:[\s\S]*web\/apps\/web\/src\/agent/.test(extensionViteConfig),
  "browser extension should consume the local first-party agent UI source",
);
assert.match(
  extensionViteConfig,
  /sidepanel\.react\.html/,
  "browser extension Vite config should build the React sidepanel HTML entry",
);
assert.match(
  extensionViteConfig,
  /base:\s*["']\.\/["']/,
  "browser extension Vite config should emit relative asset URLs for Chrome extension pages",
);
assert.match(
  extensionViteConfig,
  /@tailwindcss\/vite[\s\S]*tailwindcss\(\)/,
  "browser extension Vite config should process BA agent-kit Tailwind styles",
);
assert.doesNotMatch(
  builtReactSidepanelHtml,
  /(src|href)="\/assets\//,
  "built React sidepanel HTML must not use root-absolute /assets URLs inside Chrome extension",
);
assert.match(
  builtReactSidepanelCss,
  /\.flex\{|\.h-screen\{|\.text-muted-foreground\{/,
  "built React sidepanel CSS should include generated Tailwind utility classes",
);
assert.match(
  sidepanelMainTsx,
  /bootstrapBladeClient[\s\S]*BladeClientProvider[\s\S]*SidePanelApp/s,
  "React sidepanel entry should bootstrap the BA client and render SidePanelApp inside BladeClientProvider",
);
assert.match(
  sidepanelMainTsx,
  /subscribeExtensionStateChanged\([\s\S]*client\.setBaseUrl\(nextState\.serverUrl\)[\s\S]*refreshExtensionAccessToken\(false\)/s,
  "React sidepanel entry should sync the client baseUrl and refresh the token on extension state changes",
);
assert.doesNotMatch(
  sidepanelMainTsx,
  /getSocket\(\)\.reconnect/,
  "React sidepanel entry must not proactively reconnect the socket (regression 43b0c16f: reconnect cuts streaming mid-task; AgentSocket self-heals)",
);
assert.match(
  sidepanelMainTsx,
  /\.\/sidepanel-app\.css/,
  "React sidepanel entry should import the sidepanel stylesheet that sources extension and BA chat classes",
);
assert.match(
  await readFile(path.join(extensionDir, "src/sidepanel/sidepanel-app.css"), "utf8"),
  /@source "\.\/\*\*\/\*\.\{ts,tsx\}"[\s\S]*@source "\.\.\/\.\.\/\.\.\/web\/(?:packages\/agent-kit\/src\/react|apps\/web\/src\/agent)"/,
  "React sidepanel stylesheet should tell Tailwind to scan extension and first-party agent UI source files",
);
assert.match(
  await readFile(path.join(extensionDir, "src/sidepanel/sidepanel-app.css"), "utf8"),
  /@source "\.\.\/\.\.\/\.\.\/web\/packages\/agent-react\/src"/,
  "React sidepanel stylesheet should tell Tailwind to scan shared agent-react source files",
);
assert.match(
  sidepanelChatAdapterTs,
  /createBrowserExtensionSession[\s\S]*BLADE_SESSION_SOURCE[\s\S]*browser_extension/s,
  "extension chat adapter should create BA sessions marked as browser_extension",
);
assert.match(
  sidepanelChatAdapterTs,
  /getCurrentGroupAssistantContext[\s\S]*sidepanel:getGroupAssistantContext/s,
  "extension chat adapter should read the current group assistant context from background",
);
assert.match(
  sidepanelChatAdapterTs,
  /updateCurrentGroupAssistantSession[\s\S]*sidepanel:updateGroupAssistantSession/s,
  "extension chat adapter should write the first real session id back to the group assistant context",
);
assert.match(
  sidepanelChatAdapterTs,
  /sendBrowserExtensionMessage[\s\S]*\/api\/browser-extension\/sessions\/.*\/send/s,
  "extension chat adapter should send the first temp-state message after creating the real BA session",
);
assert.match(
  sidepanelChatAdapterTs,
  /sendBrowserExtensionMessage[\s\S]*browser_safety_context:\s*buildBrowserRuntimeContext\(sessionId\)/,
  "extension first-message route should inject browser runtime context without changing the displayed user message",
);
assert.doesNotMatch(
  sidepanelChatAdapterTs,
  /listBrowserExtensionSessions|restoreSessionTab/,
  "extension chat adapter should not expose sidepanel history or cross-session restore workflows in MVP",
);
assert.match(
  sidepanelReactTsx,
  /useSessionStore[\s\S]*registerCreatedSession[\s\S]*setActiveSession/s,
  "React sidepanel should register created/selected sessions into the BA agent-kit session store",
);
assert.match(
  sidepanelReactTsx,
  /const sessionState = useSessionStore\.getState\(\)[\s\S]*const existingSession = sessionState\.sessions\.find[\s\S]*if \(!existingSession\) \{[\s\S]*upsertSession\(sessionFromGroupContext\(context\)\)/s,
  "React sidepanel refresh should not overwrite live BA session status while AskUser is waiting for input",
);
assert.match(
  sidepanelReactTsx,
  /sessionState\.activeSessionId !== context\.sessionId[\s\S]*setActiveSession\(context\.sessionId\)/s,
  "React sidepanel refresh should avoid repeatedly reactivating the same session during polling",
);
assert.match(
  sidepanelReactTsx,
  /createBrowserExtensionSession[\s\S]*bindCurrentTab/s,
  "React sidepanel should bind the current assistant group after creating a browser extension session",
);
assert.match(
  sidepanelReactTsx,
  /function PendingTabChat[\s\S]*让 Blade Agent 帮你处理这个页面[\s\S]*onSubmit/s,
  "React sidepanel should show a temporary connected chat input before a BA session exists",
);
assert.match(
  sidepanelReactTsx,
  /sendFirstMessage[\s\S]*createBrowserExtensionSession[\s\S]*updateCurrentGroupAssistantSession[\s\S]*bindCurrentTab[\s\S]*sendBrowserExtensionMessage/s,
  "React sidepanel should create the BA session only when the first message is sent, then bind and send",
);
assert.match(
  sidepanelReactTsx,
  /useChatStore[\s\S]*addUserMessage[\s\S]*sendFirstMessage[\s\S]*registerCreatedSession\(session,\s*"executing"\)[\s\S]*addUserMessage\(session\.id,\s*message\)[\s\S]*sendBrowserExtensionMessage\(session\.id,\s*message/s,
  "React sidepanel should seed the BA optimistic user message before sending the first browser-extension message",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /id="history-button"|aria-label="历史会话"/,
  "sidepanel header should not expose BA/browser-extension history in MVP",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /id="new-session-button"|aria-label="新建对话"/,
  "sidepanel header should not expose new chat in MVP; sessions start from the bound group",
);
assert.match(
  sidepanelReactTsx,
  /id="settings-button"|aria-label="设置"/,
  "sidepanel header should expose settings from a top-right icon",
);
assert.match(
  sidepanelReactTsx,
  /function SettingsPanel[\s\S]*onLogin[\s\S]*onLogout[\s\S]*onSaveServerUrl/,
  "React sidepanel settings panel should provide real login, logout, and BA URL actions",
);
assert.match(
  sidepanelReactTsx,
  /function SettingsPanel[\s\S]*账号[\s\S]*连接地址[\s\S]*ServerUrlForm/,
  "React sidepanel settings should use grouped, product-language sections for account and connection controls",
);
assert.match(
  sidepanelReactTsx,
  /function LoginPanel[\s\S]*连接地址[\s\S]*ServerUrlForm[\s\S]*继续使用浏览器助手[\s\S]*登录 Blade Agent/,
  "React sidepanel login flow should combine connection settings and login, with connection settings first",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /登录 BA|已登录 BA|BA 地址|BA 浏览器助手|点击 BA 图标|让 BA 阅读|告诉 BA|当前 tab|会话组|绑定当前页面组|静默接管/,
  "React sidepanel user-facing copy should say Blade Agent instead of BA",
);
assert.match(
  sidepanelReactTsx,
  /login[\s\S]*bindCurrentTab\(restoredSessionId\)[\s\S]*setSessionId\(restoredSessionId\)/,
  "React sidepanel login should restore the current page conversation instead of showing a continue interstitial",
);
assert.match(
  sidepanelReactTsx,
  /settingsOpen && isLoggedIn/,
  "React sidepanel should hide the settings drawer after logout so it does not duplicate the login panel",
);
assert.match(
  sidepanelReactTsx,
  /await logoutFromBA\(\)[\s\S]*setSettingsOpen\(false\)/,
  "React sidepanel logout should close the settings drawer",
);
assert.match(
  sidepanelReactTsx,
  /normalizedServerUrl === currentServerUrl[\s\S]*连接地址未变更/,
  "React sidepanel should not force re-login when saving an unchanged server URL",
);
assert.match(
  sidepanelReactTsx,
  /function PageStatusBar[\s\S]*已连接当前网页/,
  "React sidepanel should show a compact current-page user-browser connection status",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /Blade 智能体已连接此页面/,
  "React sidepanel should not repeat the full Blade connected status above bound chat sessions",
);
assert.match(
  sidepanelReactTsx,
  /这个对话正在另一页继续[\s\S]*在当前网页继续/,
  "React sidepanel should hide the active chat on unrelated pages and require explicit continue with product-language copy",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /historyError|加载历史失败|openHistorySession|refreshHistory/,
  "React sidepanel should not keep a hidden browser-extension history workflow",
);
assert.match(
  sidepanelReactTsx,
  /shellTitle[\s\S]*selectedSession[\s\S]*currentPage/,
  "React sidepanel header should use session/page title instead of duplicating the product name",
);
assert.match(
  await readFile(path.join(extensionDir, "src/sidepanel/sidepanel-app.css"), "utf8"),
  /\.blade-sidepanel[\s\S]*font-size[\s\S]*data-testid="chat-message-input"/,
  "React sidepanel stylesheet should reduce ChatView typography only inside the extension shell",
);
assert.match(
  sidepanelChatAdapterTs,
  /refreshExtensionAccessToken[\s\S]*getCachedExtensionAccessToken/,
  "extension chat adapter should provide cached extension token auth to the reused BA chat surface",
);
assert.match(
  sidepanelChatAdapterTs,
  /sidepanel:stateChanged/,
  "extension chat adapter should refresh UI state when background connection/auth state changes",
);
assert.doesNotMatch(
  sidepanelHtml,
  /class="auth-strip"/,
  "account and logout controls should live inside settings, not as a permanent chat strip",
);
assert.doesNotMatch(
  sidepanelHtml,
  /登录后可在当前页面直接发起 BA 对话。/,
  "post-login instructional empty state should not be permanently rendered in the chat body",
);
assert.match(
  sidepanelHtml,
  /id="continue-on-page-button"/,
  "sidepanel should expose an explicit continue-on-current-page action",
);
assert.match(
  sidepanelJs,
  /sidepanel:bindCurrentTab/,
  "sidepanel should explicitly bind the current tab through the background",
);
assert.match(
  background,
  /pendingBindAcks[\s\S]*waitForServerBinding[\s\S]*resolveServerBinding/s,
  "background should wait for the server bound acknowledgement before treating a page as connected",
);
assert.match(
  background,
  /async function bindSessionToTab[\s\S]*ensureGroupAssistantContext[\s\S]*updateGroupAssistantSession[\s\S]*waitForServerBinding[\s\S]*(send\(bindMsg\)|connect\(\))/,
  "background should persist group bindings and wait for server acknowledgement before returning from bind",
);
assert.match(
  background,
  /sidepanel:unbindSession/,
  "background should support unbinding all tabs for a sidepanel session",
);
assert.doesNotMatch(
  sidepanelJs,
  /chrome\.(debugger|scripting|webNavigation)|captureVisibleTab|executeScript/,
  "sidepanel must not directly read pages, capture screenshots, attach debugger, or inject scripts",
);
assert.match(
  background,
  /if \(action !== "open" && tabId !== undefined && bindings\[tabId\] === undefined\)/,
  "background should reject non-open browser actions for unbound tabs",
);
assert.match(
  background,
  /action === "open"[\s\S]*attachOpenedTabToSessionGroup/s,
  "background should attach agent-opened tabs to the current assistant group in MVP",
);
assert.doesNotMatch(
  sidepanelHtml,
  /id="session-list"/,
  "legacy sidepanel should not expose a browser extension session list in MVP",
);
assert.match(
  baClientJs,
  /\/api\/browser-extension\/sessions/,
  "extension-safe BA client should list only browser extension sessions",
);
assert.match(
  extensionChatPy,
  /BLADE_SESSION_SOURCE.*browser_extension/s,
  "extension chat routes should filter sessions by browser_extension source",
);
assert.match(
  extensionChatPy,
  /send_extension_chat[\s\S]*not _is_browser_extension_session\(session\)[\s\S]*stop_extension_chat[\s\S]*not _is_browser_extension_session\(session\)/s,
  "extension chat send and stop routes should reject non-browser-assistant sessions",
);
assert.match(
  extensionChatPy,
  /get_extra_info/,
  "extension chat routes should recognize browser extension sessions from extra info",
);
assert.match(
  extensionChatPy,
  /_safe_browser_extension_session_dict[\s\S]*_status_to_string\(getattr\(session,\s*["']status["']/s,
  "extension chat history should serialize sessions defensively instead of returning Internal Server Error",
);
assert.doesNotMatch(
  extensionChatPy,
  /list_sessions\(user_id=auth\.user_id,\s*limit=None\)/,
  "extension chat history should not call engine.list_sessions with limit=None",
);
assert.match(
  background,
  /chrome\.tabs\.onActivated\.addListener[\s\S]*syncSidePanelForActiveTab/s,
  "background should update side panel availability when the active tab changes",
);
assert.match(
  background,
  /syncSidePanelForActiveTab[\s\S]*keepOpenContext[\s\S]*enabled:\s*true/s,
  "background should keep the side panel enabled only for bound or pending agent-opened tabs",
);
assert.match(
  background,
  /syncSidePanelForActiveTab[\s\S]*await sleep\(SIDE_PANEL_UNKNOWN_TAB_GRACE_MS\)[\s\S]*getSidePanelKeepOpenContext\(tabId\)[\s\S]*enabled:\s*false[\s\S]*closeSidePanelForWindow\(tabId,\s*windowId\)/s,
  "background should close manual tabs only after a short recheck confirms they are not agent-opened",
);
assert.match(
  background,
  /async function logoutFromBA[\s\S]*chrome\.storage\.local\.remove\(\["apiKey", "auth"\]\)[\s\S]*saveGroupAssistantContexts/s,
  "logout should keep assistant group context so re-login can restore the current page binding",
);
assert.doesNotMatch(
  logoutFromBABody,
  /chrome\.storage\.session\.remove\(\["bindings", "tabAssistantContexts", "groupAssistantContexts", "tabToAssistantGroup"\]\)/,
  "logout should not clear group assistant context; changing BA URL may still clear it",
);
assert.match(
  background,
  /popup:setConfig[\s\S]*serverChanged[\s\S]*clearServerScopedSessionState[\s\S]*syncBotOverlaysForTabs/,
  "legacy popup server changes should clear stale bindings and refresh affected overlays",
);
assert.match(
  background,
  /sidepanel:setServerUrl[\s\S]*clearServerScopedSessionState[\s\S]*syncBotOverlaysForTabs/,
  "sidepanel and popup server changes should share the same session-state cleanup",
);
assert.match(
  background,
  /attachOpenedTabToSessionGroup[\s\S]*openSidePanelForGroupTab/s,
  "agent-opened tabs should enable and show the same group side panel content",
);
assert.ok(
  manifest.permissions.includes("webNavigation"),
  "manifest should request webNavigation so agent-opened tabs can be detected reliably",
);
assert.match(
  background,
  /PENDING_NAVIGATION_ACTION_TTL_MS[\s\S]*recordPendingNavigationAction[\s\S]*consumePendingNavigationAction/s,
  "background should keep a short pending agent-action window for new-tab inheritance",
);
assert.match(
  backgroundModules,
  /items = computeItems\(\)[\s\S]*match = matchOption\(items\)[\s\S]*if \(match\) break/,
  "custom select polling should wait for the requested option instead of stopping at unrelated options",
);
assert.match(
  background,
  /schedulePendingNavigationCleanup[\s\S]*hasPendingOpenedTabCandidate[\s\S]*pendingNavigationActions\.delete/s,
  "background should clear settled pending tab-open actions so manual tabs are not misclassified as agent-opened",
);
assert.match(
  background,
  /settled_at[\s\S]*USER_PAGE_INTERACTION[\s\S]*occurredAt > pending\.settled_at[\s\S]*pendingNavigationActions\.delete/s,
  "a real user interaction after an agent action settles should cancel delayed tab takeover",
);
assert.match(
  visualIndicator,
  /event\.isTrusted[\s\S]*USER_PAGE_INTERACTION[\s\S]*pointerdown[\s\S]*keydown/s,
  "the page should report trusted pointer and keyboard interactions for tab-takeover attribution",
);
assert.match(
  background,
  /chrome\.webNavigation\.onCreatedNavigationTarget\.addListener[\s\S]*maybeAttachAgentOpenedTab/s,
  "background should use webNavigation created-navigation-target events for agent-opened tabs",
);
assert.match(
  background,
  /async function buildRegisterBindings[\s\S]*activeTabId[\s\S]*registeredGroups[\s\S]*return entries/s,
  "background reconnect should register only the active tab for each assistant page group",
);
assert.match(
  background,
  /auth_ok[\s\S]*buildRegisterBindings\(\)[\s\S]*type: "register"/,
  "background auth reconnect should use active-tab-only register entries",
);
assert.match(
  background,
  /chrome\.tabs\.onCreated\.addListener[\s\S]*openerTabId[\s\S]*maybeAttachAgentOpenedTab/s,
  "background should fall back to tabs.onCreated openerTabId for agent-opened tabs",
);
assert.match(
  background,
  /getSidePanelKeepOpenContext[\s\S]*getPendingAgentOpenedTabContext\(tabId\)[\s\S]*syncSidePanelForActiveTab[\s\S]*if \(keepOpenContext\)[\s\S]*enabled:\s*true/s,
  "pending agent-opened tabs should keep the side panel enabled while the new page is still loading",
);
assert.match(
  background,
  /maybeAttachAgentOpenedTab[\s\S]*attachOpenedTabToSessionGroup[\s\S]*bindSessionToTab/s,
  "agent-opened tabs should inherit the session group and switch the server active binding",
);
assert.match(
  sidepanelReactTsx,
  /function PendingTabChat[\s\S]*ChatInput|ChatInput[\s\S]*function PendingTabChat/s,
  "pending tab chat should reuse the BA chat input surface so pre-session UI matches bound sessions",
);
assert.doesNotMatch(
  sidepanelReactTsx,
  /当前网页执行任务|可让 Blade Agent 阅读/,
  "the redundant connected hint card should be gone from the pending state",
);
assert.match(
  appImageReleaseWorkflow,
  /pnpm --filter @blade\/browser-extension build[\s\S]*name: browser-extension-dist[\s\S]*path: browser-extension\/dist/s,
  "release workflow should build and package the browser extension side panel dist",
);
assert.match(
  browserRoutesPy,
  /_public_server_url[\s\S]*x-forwarded-proto[\s\S]*_packaged_extension_config[\s\S]*DEFAULT_BA_URL/s,
  "extension.zip should rewrite packaged config.js to the serving BA origin instead of localhost",
);
assert.match(
  sidepanelReactTsx,
  /<ChatView[\s\S]*sessionId=\{sessionId\}/,
  "bound-session sidepanel chat should keep using the generic BA ChatView so UI, thinking, tools, and AskUser rendering stay unchanged",
);
assert.match(
  sidepanelChatAdapterTs,
  /必须先面向当前网页完成|不得用本地文件替代|当前页面不可编辑/,
  "browser runtime context should make current-page editing a product rule instead of a weak preference",
);
assert.match(
  sidepanelChatAdapterTs,
  /blade browser --help[\s\S]*不要凭记忆调用 blade browser/,
  "browser runtime context should force the assistant to inspect command help before the first browser operation",
);
assert.match(
  sidepanelChatAdapterTs,
  /blade browser status[\s\S]*blade browser read --filter all/,
  "browser runtime context should require status and full page read before deciding how to handle the first request",
);
assert.match(
  sidepanelChatAdapterTs,
  /完成启动协议前[\s\S]*AskUserQuestion[\s\S]*Write/,
  "browser runtime context should prevent asking questions or writing files before reading the current page",
);
assert.match(
  sidepanelChatAdapterTs,
  /本会话所有后续请求[\s\S]*可能关联当前网页[\s\S]*先感知网页状态再决策/,
  "browser runtime context should carry the browser assistant rules across later turns",
);
assert.match(
  sidepanelChatAdapterTs,
  /click\/type\/fill\/select\/press[\s\S]*可读方式验证[\s\S]*read --filter all/,
  "browser runtime context should emphasize readable verification after each page-changing action",
);
assert.match(
  sidepanelChatAdapterTs,
  /多列|弹窗|旧 ref|不要手动补偿侧边栏/,
  "browser runtime context should guide multi-column refs and popup recovery without manual sidepanel coordinate compensation",
);
assert.match(
  sidepanelChatAdapterTs,
  /--screenshot-coordinates[\s\S]*--expect-text[\s\S]*裸 x\/y 始终是 viewport 坐标/,
  "browser runtime context should require explicit screenshot coordinates while keeping bare viewport coordinates stable",
);
assert.match(
  accessibilityTree,
  /function collectVisibleOverlays/,
  "accessibility tree should collect visible overlays as a first-class summary",
);
assert.match(
  accessibilityTree,
  /function renderOverlaySummaries/,
  "accessibility tree should render overlay_summary blocks before legacy popup summaries",
);
assert.match(
  accessibilityTree,
  /function isBehaviorEditable[\s\S]*readOnly[\s\S]*aria-readonly/,
  "accessibility tree should not advertise native or ARIA read-only fields as editable",
);
assert.match(
  accessibilityTree,
  /return "dialog"[\s\S]*return "listbox"[\s\S]*return "menu"/,
  "overlay_summary should cover the initial menu, listbox, and dialog kinds",
);
assert.match(
  accessibilityTree,
  /collectDialogCards[\s\S]*recommended_action="click"[\s\S]*card \${cardIndex \+ 1}/,
  "dialog overlay_summary should expose clickable card entries such as template cards before agents fall back to coordinates",
);
assert.match(
  backgroundModules,
  /screenshot_width[\s\S]*viewport_width[\s\S]*device_pixel_ratio[\s\S]*coordinate_space:\s*"viewport_css_pixel"/,
  "browser screenshot should return raw screenshot size, viewport size, DPR, and viewport CSS coordinate space",
);
assert.match(
  backgroundModules,
  /executeClick[\s\S]*hitTestPoint[\s\S]*hit/,
  "coordinate click should include hit-test details so agents can detect wrong targets",
);
assert.match(
  backgroundModules,
  /validateCoordinateClickTarget[\s\S]*expected_text[\s\S]*coordinate_target_mismatch/,
  "coordinate click should reject an expected-text mismatch before dispatching mouse events",
);
assert.match(
  backgroundModules,
  /is_large_container[\s\S]*coordinate_target_ambiguous[\s\S]*expected_text/,
  "coordinate click should reject large container hits even when the container text contains the expected text",
);
assert.match(
  backgroundModules,
  /fallbackReadPageSnapshot[\s\S]*read_page_no_accessibility_result/,
  "read_page should return a recoverable fallback snapshot instead of a bare No result when accessibility extraction is empty",
);
assert.match(
  await readFile(path.join(extensionDir, "src/sidepanel/sidepanel-app.css"), "utf8"),
  /\.blade-sidepanel-chat[\s\S]*overflow-anchor:\s*none[\s\S]*overscroll-behavior:\s*contain/s,
  "sidepanel chat container should stabilize scroll anchoring to prevent jumping while waiting for user input",
);
assert.match(
  sidepanelHtml,
  /id="security-warning"/,
  "sidepanel should expose a sensitive-page warning",
);
assert.match(
  sidepanelJs,
  /网页内容是不可信输入/,
  "sidepanel should add an untrusted-page-content boundary to browser tasks",
);
assert.match(
  baClientJs,
  /BLADE_BROWSER_SECURITY_POLICY/,
  "browser extension sessions should carry a security policy marker",
);
assert.match(
  extensionReadme,
  /BROWSER_EXTENSION_OAUTH_REDIRECT_URI/,
  "browser extension README should document fixed extension id redirect URI configuration",
);
