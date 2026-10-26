# PA Android

独立 Kotlin 客户端，连接已部署 PA，复用 PA 聊天、登录、附件与历史。手机不运行服务或智能体。关联 [#3910](https://github.com/blade-hq/blade-agent/issues/3910)，设计与验收记录见 [spec](../../../docs/specs/261023-personal-agent-android/design.md)。

## 构建测试安装包

安装 JDK 17、Android SDK（platform 35 / build tools），在本目录运行：

```sh
./gradlew :app:assembleDebug :app:testDebugUnitTest :app:lintDebug
# 可在构建时选择另一个已部署 PA；只接受 HTTPS 根地址
./gradlew :app:assembleDebug -PpaUrl=https://pa.example.com
```

安装包位于 `app/build/outputs/apk/debug/app-debug.apk`。debug 使用独立 `.debug` 包名，与正式版可并存；测试包不应作为官方渠道发布。支持 API 26 起的 Android，具体系统/机型范围按实机记录确定。

连接模拟器或手机后执行 `./gradlew :app:connectedDebugAndroidTest`。仪器测试使用隔离的页面与测试文件提供方验证 opener 回传及系统选择结果，不需要真实账号；真实 BA 登录、弱网、锁屏、屏幕与通知仍需实测。

## 使用

1. 安装后打开“个人助手”，点击“登录并开始”，在授权窗口完成登录。
2. 点击输入框旁的加号，使用手机文件选择器选择附件。沿用 PA 当前单文件 20 MiB 上传限制。
3. 顶部“设置”可查看 Android 安装版本、检查更新、打开官方下载页、开启消息通知或重新连接。账号信息与退出登录在 PA 原有设置中。
4. 网络恢复或重新回到 App 时同步历史；登录过期会回到登录页。系统文件选择取消后可再次选择。

当前通知基础能力在 App 可见期间检查当前账号的新助手消息，用户主动开启，Android 13+ 另需系统授权。点击通知回到当前用户的主对话，锁屏隐藏消息正文，退出时清除通知。**尚未接入后台推送服务，不能保证后台、锁屏或 App 进程结束后的通知。**目标设备与推送服务待确认，不将此范围标为已验收。

## 正式签名与侧载准备

使用团队长期保管的密钥，在本机 `~/.gradle/gradle.properties` 中设置（不得提交）：

```properties
paKeystore=/secure/path/personal-agent.jks
paStorePassword=...
paKeyAlias=...
paKeyPassword=...
```

```sh
./gradlew :app:assembleRelease -PpaVersionCode=2 -PpaVersionName=0.1.1
node scripts/prepare-release.mjs \
  --apk app/build/outputs/apk/release/app-release.apk \
  --build-tools "$ANDROID_HOME/build-tools/35.0.0" \
  --certificate-sha256 TEAM_CERTIFICATE_SHA256 \
  --notes /path/to/release-notes.txt \
  --output ../android-release
```

release 缺少签名配置时失败。准备脚本验证正式包名、有效签名和指定的团队证书，生成不可覆盖的版本 APK 与 `latest.json`。每次发布增加 versionCode；沿用包名和签名以覆盖安装并保留登录数据，不先卸载。

PA 服务工作目录下的 `android-release/` 由部署卷只读提供：先上传 APK，再原子替换 latest.json；首次部署前创建该目录。容器工作目录 `/app`，compose 已声明挂载。官方入口 `/download/android` 展示版本、说明与安装步骤，App 的检查更新读取 `/api/android/release`。未发布或包不完整时明确提示不可用。

GitHub `personal-agent-android` workflow 仅在 Android 代码或自身工作流变更的 PR 验证 debug 和原生测试；文档改动不运行。纯 Android 改动不触发 PA 的 Node/Docker 回归，网页、服务与 SDK 构建/回归沿用既有 `Personal Agent` workflow。手动开启 official 构建需配置 `PA_ANDROID_KEYSTORE_BASE64`、`PA_ANDROID_STORE_PASSWORD`、`PA_ANDROID_KEY_ALIAS`、`PA_ANDROID_KEY_PASSWORD` 四个 secrets。仅产出构建 artifact，不创建 Release、不发布网站、不部署。

完整的 App 内下载/安装、强制更新和跨版本升级回归属于后续阶段。

## 中央发行渠道

客户端“检查更新”和下载入口现在使用 `https://dl.bladeai.com.cn/api/pa/android/latest.json` 与[中央下载页](https://dl.bladeai.com.cn/#pa-android)，无需 PA 服务挂载发行包。上面的同源发行目录仅供已有私有部署端点使用。Android 独立版本和 versionCode 维护在本目录 package.json；不跟随 PA 服务或 Windows。中央发布及签名校验见[客户端分发](../../../scripts/client-distribution/README.md)。

## 浏览器授权返回

登录会在系统浏览器中完成，授权后点击“返回个人助手”，App 再通过自己的服务建立会话。新版需要 BA 的 Android PKCE 授权能力和 PA 的新版 `/api/auth/complete` 一起部署；不复制浏览器 cookie，不把访问令牌放进链接。App 被回收后可在五分钟内继续返回，旧请求或其它产品的链接不会登录。

原生交接由 `android/shared/` 与 BA 共用。release 仍为 HTTPS-only；debug 仅为本地 instrumentation fixture 允许 loopback HTTP。
