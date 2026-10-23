import type { CapacitorConfig } from "@capacitor/cli"

/**
 * 壳只负责加载远程页面，不打包前端资源。
 *
 * 这样前端发版后用户重开 App 就是新版，壳本身几乎不需要升级——iOS 无法自升级
 * 这个限制才不会成为负担。`webDir` 指向的 public/ 只放一个网络不可用时的兜底页。
 *
 * release 包默认进入 Day 环境；debug 包会进入本地开发地址。Android 的 network_security_config 与 iOS 的 ATS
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
      // 逐个列出实际会跳转到的固定服务主机：Capacitor 的主机掩码对
      // `*.bladeai.com.cn` 只能覆盖一级子域，oauth / agent.preview 这类
      // 多层子域会漏匹配，导航被外抛到系统浏览器，登录态随之丢失。
      "oauth.bladeai.com.cn",
      "agent.bladeai.com.cn",
      "agent.preview.bladeai.com.cn",
      "oauth.preview.bladeai.com.cn",
      "day.bladeai.com.cn",
      "beta.bladeai.com.cn",
      "open.feishu.cn",
      "accounts.feishu.cn",
      "open.larksuite.com",
      "accounts.larksuite.com",
      // HostMask 按点分段匹配，IPv4 地址的四段都必须列出。
      "192.168.*.*",
      "10.*.*.*",
      "localhost",
    ],
    // Android 侧的明文放行由 network_security_config.xml 控制。
    // 不设置 `cleartext`，避免 Capacitor 同步时生成全局 usesCleartextTraffic；
    // 正式包和 debug 均需支持用户选择的私有 HTTP 部署，目标地址无法预先列举。
  },
  ios: {
    limitsNavigationsToAppBoundDomains: false,
  },
}

export default config
