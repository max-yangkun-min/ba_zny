# 四端独立版本与在线升级

承接 #3925；基线 005d485b5。用户授权部署 gpu11 下载服务并在验证后合并。

## 需求与边界

BA / PA × Windows x64 / Android 各有独立版本，服务和 SDK 发布不改变客户端版本。Windows 包携带 daemon；daemon 发生变化时需要分别构建并提升两个 Windows 客户端版本。Android 不携带 daemon，无需因 daemon 改动发包。

客户端下载与更新均由 https://dl.bladeai.com.cn 提供。离线时只影响检查更新，不阻断登录和聊天。不改 BA/PA 服务发布，不引入版本握手或强制最低版本。

## 设计

- 四端版本来源分别是各自 package.json（Android 同时记录递增 versionCode）；构建覆盖版本仅用于 CI 验证，不作为推荐发布版本。
- 中央服务使用 nginx 静态分发，不增加应用服务器或数据库。`/api/{ba|pa}/{windows-x64|android}/latest.json` 返回对应产品/平台、版本、包 URL、长度、SHA-256、源码与签名信息。Windows 另记录所捆绑 daemon 的 SHA-256。
- `/api/latest` 固定指向 PA Windows，使已经分发且只认识此 URL 的客户端能到达第一次更新。不会依据服务端版本选择包。
- 发布脚本检查应用身份、签名/daemon 摘要与版本递增。先以不可覆盖方式放好版本化安装包，再原子替换 latest.json；无包不伪造版本。更新页对缺失包展示暂无发布。
- Windows 共用 BA desktop 的 Updates；检查产品/平台、HTTPS、包大小和 SHA-256，写临时文件，验证后 rename，取消时终止流并清理临时文件。仅本地设置页面允许手动检查/安装；自动检查不阻塞窗口，BA/PA 均提供持久化开关以支持离线部署。安装前停止捆绑 daemon。
- Android 检查本平台 versionCode，打开中央下载页面，由 Android 系统完成覆盖安装和签名一致性验证。PA 不再依赖每个 PA 部署额外挂载发行包。

## 覆盖与验证

覆盖 Windows 主进程/预加载/设置、PA 消费共享更新器、两个 Android 原生入口、Gradle 版本、构建 workflow、发布脚本、中央 nginx 和下载页。真实 bug 回归验证：跨产品拒绝、摘要/长度错误拒绝、取消下载、重复检查和预发布版本比较；发布验证覆盖重复/倒退版本和先包后清单。

最终证据交付时补充；Windows 实机与 Android 真机验收单独记录，不以模拟或单测冒充。Windows 目前仍为未签名内部试用包；Android 必须保留长期签名，不发布 debug 身份为正式包。
