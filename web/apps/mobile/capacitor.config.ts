import type { CapacitorConfig } from "@capacitor/cli"

/**
 * 壳只负责加载远程页面，不打包前端资源。
 *
 * 这样前端发版后用户重开 App 就是新版，壳本身几乎不需要升级——iOS 无法自升级
 * 这个限制才不会成为负担。`webDir` 指向的 public/ 只放一个网络不可用时的兜底页。
 *
 * 切 HTTPS 时不重新发包：由服务端保留 http → 301 → https，这里的地址继续可用。
 * 届时 Android 的 network_security_config 与 iOS 的 ATS 例外仍需保留，
 * 因为跳转前的第一跳仍是明文。
 */
const config: CapacitorConfig = {
  appId: "cn.com.bladeai.agent",
  appName: "Blade AI",
  webDir: "public",
  server: {
    // 刻意不设 server.url：壳先加载本地引导页（public/index.html）由它决定去哪个环境。
    // server.url 是编译期常量，设了就再也换不掉，测多环境只能重新发包。
    //
    // allowNavigation 决定哪些地址能留在 WebView 内。登录会从 8020 跳到同域名
    // 19000 端口的 Casdoor 再跳回 8020 回调，不放行的话这一跳会被交给系统浏览器，
    // 回调落在浏览器里，WebView 自己的登录态永远建不起来（token 存在 localStorage）。
    // 按主机名匹配、不区分端口，一条覆盖同域名下所有端口。
    allowNavigation: ["*.bladeai.com.cn", "bladeai.com.cn", "192.168.*", "10.*"],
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
