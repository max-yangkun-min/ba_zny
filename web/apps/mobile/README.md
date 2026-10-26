# Blade Agent（BA）Android 客户端

这是加载 Blade Agent 移动端 Web 界面的 Capacitor 壳。独立 PA Android 客户端位于 `apps/personal-agent/android`，两者使用不同包名与服务。业务登录、会话列表和聊天消息继续复用 `web/apps/web`，壳只负责 Android WebView 的生命周期和系统返回键。

## 构建

在仓库的 `web/` 目录安装依赖后同步原生工程：

```bash
pnpm install
pnpm --filter @agent/mobile sync
cd apps/mobile/android
./gradlew assembleProdRelease
```

产物位于 `app/build/outputs/apk/prod/release/`（相对于上述 `apps/mobile/android` 目录）。没有签名配置时可以生成用于内测验证的 unsigned 包；对外分发必须使用同一把长期保存的签名密钥，否则旧版无法覆盖升级。

本地手机联调使用 debug 包，回到 `web/` 目录运行：

```bash
./apps/mobile/build-debug.sh
```

debug 包启动后会自动进入 `http://192.168.130.248:8020/chat`，网络配置允许局域网 HTTP；摇一摇仍可回到环境选择页。手机和开发机需要处于同一网络。

## 官方下载页

`public/download.html` 指向 [中央下载页](https://dl.bladeai.com.cn/#ba-android)。原生“检查更新”入口读取 BA Android 专属清单，用 versionCode 判断更新；下载后由系统确认覆盖安装。版本与构建号维护在本目录 package.json，独立于 BA 服务和其他客户端。发布步骤见[客户端分发](../../../scripts/client-distribution/README.md)。

## 第一阶段手工验收

- 从官方域名下载页安装 APK，确认首次安装引导和版本号可见。
- 完成统一登录，确认 OAuth 跳转仍在 App 内，返回键可以回到前一页。
- 打开会话并收发文字；刷新、杀进程重开后确认登录态和会话历史仍在。
- 关闭网络确认 App 显示断网提示；恢复网络后点击重试或继续发送。
- 使用常见 Android 版本和横竖屏检查聊天界面没有明显裁切。

## 网络策略

release 和 debug 都支持用户在原生壳引导页选择的私有 HTTP 服务。交付地址可能是局域网 IP 或自定义域名，无法预先列成 Android 的 domain-config，因此共同使用允许明文的 network security config；它只允许请求原本使用 HTTP 的地址，不会把 HTTPS 地址降级。证书校验和 WebView 的混合内容限制保持系统默认。`allowNavigation` 继续控制留在 WebView 内的目标，不增加任意公网导航白名单。

`client-distribution` workflow 同步 Capacitor 并验证 BA Android 构建与 lint；本地可验证 `assembleProdRelease`、`assembleDevDebug`、`lintProdRelease` 和 APK 内实际网络策略。官方 APK 签名、部署与真实账号登录不在构建验证中完成。

## 浏览器登录回传

Android 登录在系统浏览器完成飞书等授权后，点击“返回 Blade Agent”唤回 App；返回按钮指定 App 包名，不依赖域名自动验证；页面另有 HTTPS 应用链接入口。App 通过仅保存在本机的 S256 PKCE 凭据换取自身 HttpOnly 登录 cookie，浏览器 cookie 不需要同步。五分钟内从浏览器返回支持 App 进程重建。

BA 服务须同时具备 `/api/auth/sdk/android-session` 与 Android PKCE 授权能力。源码与两端共用原生交接见 `android/shared/`；域名关联和回调页见 `scripts/client-distribution/`。实现与验收见 [设计](../../../docs/specs/261026-android-browser-login/design.md)。
