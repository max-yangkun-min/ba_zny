# 实施计划

## 说明

按用户要求，本 spec 的产出合并为一个 PR。因涉及新建 Capacitor 壳工程，`android/` 与 `ios/` 会带入大量生成的脚手架文件，PR 文件数会明显超过仓库建议的 8 个。PR 描述中需列出手写文件清单，让 review 能聚焦。

标注 🔑 的任务依赖外部账号或凭据，需要用户操作，代码侧只能预留配置位。

---

- [ ] 1. 输入框连接入口
  - `ChatInput` 工具条新增连接图标按钮（lucide `Plug`），置于 `+` 右侧，不并入 `+` 菜单
  - 新增连接面板组件：可用项「连接到手机」，其余三项带「敬请期待」标签且不可点击
  - 「连接到手机」展开 Android 二维码与安装步骤，iOS 走文字说明
  - 二维码使用本地库生成，不引入任何外部网络依赖
  - **在手机端与原生壳内隐藏「连接到手机」**（`MobileChatPage` 直接使用完整 `ChatInput`，不处理会自指）
  - 验证 `app.css` 的 `chat-compact` / `mobile-input-compact` 对新按钮的尺寸影响
  - `agent-react` 侧不同步
  - _需求：6_

- [ ] 2. Capacitor 壳工程
  - 在 `web/apps/mobile/` 初始化 Capacitor，配置远程 URL 指向 `beta.bladeai.com.cn:8020`
  - Android：`network_security_config.xml` 仅对该域名放行明文
  - iOS：`Info.plist` 的 `NSExceptionDomains` 仅列出该域名
  - Android 返回键接 `webView.goBack()`
  - 监听 `appStateChange`，后台超时回前台后 reload
  - OAuth 跳转保持在同一 WebView 内完成，不外抛系统浏览器
  - 应用图标、启动页、应用名
  - _需求：1_

- [x] 3. 明文 HTTP 下的设备能力 —— **核查后确认大部分无需处理**
  - [x] 剪贴板：`copyToClipboard()` 已有 `execCommand` 兜底，无需改动
  - [x] 文件选择：Capacitor 默认已处理
  - [x] `native-shell.ts`：经 `window.Capacitor` 全局对象适配，不给 apps/web 加依赖
  - ~~语音输入~~：流式 PCM 架构，原生插件拿不到实时流；HTTPS 上线后自动可用，本期不做
  - ~~`blob:` 下载~~：与 HTTPS 无关的 WebView 固有限制，本期不做，列入已知限制
  - _需求：3_

- [x] 4. 升级机制
  - [x] 新增 `GET /api/mobile/release` 与安装包下发接口，无需鉴权，**未改动 `GET /api/version`**
  - [x] 发布目录按服务进程工作目录解析（`data/mobile-releases`），容器内可达
  - [x] `publish-android.sh`：校验版本一致、复制安装包、算 SHA256、写清单
  - [x] APK 版本号构建时注入（`-PbladeVersionName` / `-PbladeVersionCode`）
  - [x] Android 提示去电脑端重新扫码；iOS 低于 `min_version` 时不可关闭地引导 TestFlight
  - ~~App 内下载安装与 `REQUEST_INSTALL_PACKAGES`~~：改为只提示，理由见需求 2
  - _需求：2_

- [ ] 5. iOS 推送 🔑 **（本期不做，延后）**
  - `db_models.py` 新增 `push_devices` 表，token 重复上报时更新而非新增
  - 新增 device token 上报接口
  - `chat:end` 与 AskUserQuestion 触发点接入推送
  - 抑制规则：用户有 Socket.IO 连接在对应 session room 中时不推送
  - 推送失败旁路化，记录日志后继续，不影响会话流程
  - 点击通知打开对应会话
  - 壳侧：首次遇到通知场景时才请求权限，不在启动时请求
  - 🔑 需要 Apple 侧配置 Push capability 与 APNs Key (.p8)
  - 🔑 需要验证服务器能否连通 `api.push.apple.com`
  - 注意 TestFlight 构建走 production APNs 环境
  - _需求：4_

- [ ] 6. 通知兜底 🔑 **（本期不做，延后）**
  - 注：webhook 只能发群机器人。要单发同事需走飞书自建应用（拿 user_id 调消息接口），量级不同，需重新设计
  - 复用任务 5 的触发点与抑制规则，向 IM webhook 发送消息
  - 消息含会话名称与可点击链接
  - 未配置时静默跳过；调用失败记录日志后继续
  - 🔑 需要用户提供飞书 / 企业微信机器人 webhook 地址
  - _需求：5_

- [ ] 7. 分发准备 🔑
  - 🔑 Apple：App Store Connect 建 app record、创建 TestFlight 内部测试组、加入 5 名同事
  - 🔑 Android：生成并备份签名密钥
  - 二维码落地页：写明未知来源授权、纯净模式关闭步骤，提示不要用微信扫码
  - 日历提醒：TestFlight 构建 90 天过期前重传
  - _需求：1、2_

- [ ] 8. 真机验证
  - Android：安装、登录、发消息、上传附件、语音输入、下载文件、返回键、后台恢复重载、自升级全流程
  - iOS：同上（自升级替换为更新提示），外加推送收取与点击跳转
  - 两端确认前端发版后重开 App 能拿到新版
  - _需求：1、2、3、4_

---

## 验证前置

以下几项如果不成立会推翻方案的一部分，建议尽早确认：

1. **同事手机中是否有 HarmonyOS NEXT 机型**（Mate 60 / Mate 70 / Pura 70 等升级后不能装 APK）。占比高的话 Android 这一半的价值需要重新评估。
2. **服务器能否连通 `api.push.apple.com`**。不通则 iOS 推送整体不成立。
3. **IM 机器人 webhook 是否可用**。
</content>
