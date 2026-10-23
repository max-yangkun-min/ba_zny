# 实施与验收记录

- [x] Android 外壳代码：登录窗口、系统文件选择、Cookie、返回与断网恢复；真实账号登录尚待实机。
- [x] PA 手机恢复与公开下载、版本信息，附用户隔离和发布错误测试。
- [x] 运行期间的通知授权、消息来源、点击回到对话及退出清理。
- [ ] 后台通知通道：目标手机/服务商待用户回复，不能标记本期通知整体验收完成。
- [x] 构建、CI、签名与发布准备脚本、使用说明。
- [ ] 本期整体回归，创建一个 PR（Related to #3910），跟进 review/CI。

## 证据

| 场景 | 实现位置 | 验证 | 结果 |
| --- | --- | --- | --- |
| 原生构建与导航/更新单元测试 | android/ 下 Gradle 与 app/src/test | assembleDebug、testDebugUnitTest、lintDebug；新增仪器测试 APK 可编译 | 本轮本地 debug APK、测试 APK、5 项 JVM 测试与 lint 通过，最终 CI 待补 |
| 登录与取消、Cookie 重开 | MainActivity、WebViewHostTest | 已加入 opener/postMessage 仪器测试；真实账号需实机 | Android 35 本地模拟器 opener/postMessage 测试通过，真实账号未验证 |
| 附件选择、取消、上传、历史恢复 | MainActivity、PA 现有上传/历史接口 | 已加入 content URI 读取仪器测试；PA 原有回归通过 | Android 35 本地模拟器 content URI 读取和不可信 iframe 文件选择拒绝通过；真机上传未验证 |
| PA 端点权限与升级元数据 | server/android.ts、tests/android.test.ts | PA 全量 176 项通过；新增身份恢复测试与两项 Android 测试共 3 项通过；typecheck、生产 build 通过 | 本轮 Android 端点/身份恢复 3 项测试及 typecheck 通过；最终 CI 待补 |
| 通知权限、点击、退出、后台边界 | AppNotifications、mobile/messages | 服务端游标、用户隔离与注销测试通过 | Android 通知实测、后台通道未完成 |
| 正式签名与官方下载 | 发布准备脚本 | 团队签名/域名部署 | 未执行生产操作 |

## 本轮 review 收尾

- 顶层 PA 文档捕获 file-input click 并按次消耗，阻止预览 iframe 请求系统文件。
- 独立测试 Provider 使用 Java，避免测试 APK 进程缺少 Kotlin 运行库；登录夹具写入后关闭文档。
- 经用户确认保留官方下载、版本与前台提醒能力，模块及接口命名收窄为 Android。
- Android workflow 仅响应原生代码/自身 workflow，排除文档；纯 Android 目录改动不触发 PA Node/Docker 回归。主 CI 不增加任务。
