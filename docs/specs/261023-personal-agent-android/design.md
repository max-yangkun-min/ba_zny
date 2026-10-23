# PA Android 第一版设计

基线：`12c8467d6`（main），关联 #3910。独立工作区，保留原工作区尚未提交的 Windows 客户端修改。

## 架构与原因

采用 Kotlin + 系统 WebView，复用 PA 已部署 React 界面和 PA HTTP/SSE。Android 包拥有加载错误页、返回键、系统文件选择、Cookie 持久化、通知与版本入口；PA 服务继续拥有用户时间线、附件与任务。手机不运行智能体，不保存 BA 凭据，不连接 BA 内部接口。

Android 最低 API 26，target/compile API 35，作为本期可构建的起点，实际支持机型需实机验收。服务地址在构建时确定，默认 PA 预览域名；产品内不让用户填写服务器地址。发行包只使用 HTTPS，debug 可通过单独构建属性指向模拟器服务。

## 认证与隔离

现有 `web/api.ts` 使用 window.open + postMessage。原生 `WebChromeClient` 提供独立子 WebView 保留 opener 关系与 Cookie jar，完成/取消时清理窗口。登录弹窗可访问 HTTPS 身份提供方但不获得原生文件或通知能力。主窗口仅保留 PA origin，第三方链接交系统浏览器。证书错误沿用系统拒绝，文件 URL 访问关闭。

若实际身份提供方拒绝嵌入登录，须使用系统浏览器的一次性交换流程；当前不在未验证时宣称支持该身份提供方。BA 授权码仍由 PA 服务端通过公开 SDK 兑换，保留来源、state、Cookie 校验。

## 附件与恢复

原生只接受顶层 PA 文档捕获到的 file input click：顶层事件不会跨 iframe 文档冒泡，每次原生选择请求消耗一次记录。仅检查 WebView URL 无法区分预览 iframe，不能作为文件选择的授权依据。

主 PA 窗口的 file input 使用系统 ACTION_OPEN_DOCUMENT，由 URI 临时授权读取，不申请全盘存储权限。取消、重新选择与 Activity 销毁均完成旧 ValueCallback。上传仍走现有 `/api/files`，保留 20 MiB 服务端限制、用户隔离与 reset 行为。

前台恢复由原生分发 `pa:resume` 事件，PA 与浏览器 online/visibility 恢复共享刷新逻辑；重读 profile、snapshot，恢复现有 SSE 游标路径，不重发业务输入。HTTP 与 tRPC 的未授权错误统一让身份失效。离线提示不依赖原生桥。

## 下载与版本

PA 新增公开 `/download/android`、`/api/android/release` 与受限的 APK 下载路由。版本元数据与 APK 放在 PA 工作目录 `android-release/`，先上传不可变 APK 再原子发布 latest.json。没有发布文件时明确返回未发布/不可用，不捏造版本或下载链接。

原生读取实际包 versionCode/versionName，以构建号比较远端元数据；首版手动打开官方 HTTPS 下载页安装，保留 Cookie 数据。此契约只属于 PA Android 发包，不改变 SDK/BA 握手和版本规则。

签名从外部 Gradle 属性读取，正式 release 缺少签名时构建失败；debug 包使用独立包名，避免把个人 debug 签名变成正式用户的升级身份。发布脚本生成 APK 大小和 SHA-256，并核对包名、构建号与签名。

## 覆盖面与验证

覆盖 PA Web、Android WebView 的登录、附件、snapshot/SSE、回前台、退出及错误恢复；BA SDK 消费链不变。下载/版本端点默认离线测试，临时目录隔离。原生导航与更新判定做 JVM 测试，文件选择及 WebView 登录使用仪器测试和真实设备验收。

通知基础能力通过当前会话 Cookie 查询 `/api/android/messages`，仅在 App 可见且用户开启提醒时每 15 秒查询。首次连接建立游标不重放旧通知，分页按消息序号前进，只取已持久化的 PA assistant 消息。原生请求禁止跨域重定向；登录变化、退出、权限关闭及过时响应不产生旧账号通知。批量消息合为一条，锁屏默认隐藏正文，点击回到当前用户主会话。

后台通道仍待用户选择目标设备后补全。目前没有后台服务或设备推送供应商，App 不可见时停止查询；恢复前台会补齐消息。设置和使用说明如实展示当前范围，不能把前台通知标为锁屏/进程结束后的推送完成。不能用 mock 或 JVM 测试替代这些真实证据。

Android CI 仅在 Android 源码、构建或自身 workflow 改动时运行；普通 PA/SDK 和文档改动不启动模拟器。PA workflow 排除纯 Android 目录改动，保留网页、服务和 SDK 的现有构建回归，不向主 CI 增加 Android job。
