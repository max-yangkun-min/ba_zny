import type { CapacitorConfig } from "@capacitor/cli"

/**
 * 壳只负责加载远程页面，不打包前端资源。
 *
 * 这样前端发版后用户重开 App 就是新版，壳本身几乎不需要升级——iOS 无法自升级
 * 这个限制才不会成为负担。`webDir` 指向的 public/ 只放一个网络不可用时的兜底页。
 *
 * 默认 Day 环境使用 HTTPS；Android 的 network_security_config 与 iOS 的 ATS
 * 例外仍需保留，因为 Beta 与用户手工填写的内网地址仍可能使用明文 HTTP。
 */
const config: CapacitorConfig = {
  appId: "cn.com.bladeai.agent",
  appName: "Blade AI",
  webDir: "public",
  server: {
    // 刻意不设 server.url：壳先加载本地引导页（public/index.html）由它决定去哪个环境。
    // server.url 是编译期常量，设了就再也换不掉，测多环境只能重新发包。
    //
    // allowNavigation 决定哪些地址能留在 WebView 内。Blade 登录会在 8020、19000
    // 与飞书开放平台之间跳转；任一顶层导航不在白名单时都会被交给系统浏览器，
    // callback 和登录态也随之留在浏览器，App 自己拿不到 token。
    // 飞书实际链路为 open.feishu.cn → accounts.feishu.cn；Lark 保留同构变体。
    allowNavigation: [
      "*.bladeai.com.cn",
      "bladeai.com.cn",
      "open.feishu.cn",
      "accounts.feishu.cn",
      "open.larksuite.com",
      "accounts.larksuite.com",
      "192.168.*",
      "10.*",
    ],
    // Android 侧的明文放行由 network_security_config.xml 控制，
    // 不依赖这里生成的全局 usesCleartextTraffic（networkSecurityConfig 优先级更高）。
    cleartext: true,
  },
  ios: {
    // 明文域名下 WKWebView 仍需允许内联媒体播放
    limitsNavigationsToAppBoundDomains: false,
  },
}

export default config
