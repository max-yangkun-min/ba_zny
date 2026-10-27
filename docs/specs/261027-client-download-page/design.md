# 官方下载页与 macOS 分发

## 目标与边界

将现有版本清单改为正式下载落地页：个人助手排在 Blade Agent 前面，首屏默认推荐个人助手；自动识别系统，同时直接展示其它产品/系统的下载入口；不保留安装指南。

用户随后明确授权部署至 gpu11。此次上线也接入前一步已验证的两款 macOS ARM64 签名包，取代[macOS 本地签名任务](../261027-desktop-macos-signing/design.md)中“不发布下载站”的阶段边界。包仍未公证，不把它标为正式公证发行；页面在主按钮附近及 macOS 下载行明确标记，仅支持 M 系列 Mac。浏览器识别系统不能可靠判断所有 Mac 的 CPU，因此按钮明确写“Mac（M系列）”，不把系统识别当成 Intel 支持。

## 实现

继续使用单个自包含 HTML，无外部 CDN、字体或新增前端依赖。用户代理 Client Hints 优先，缺失时用 UA；带触摸能力的 Mac UA 识别为 iPad/iOS。系统识别只是推荐，不隐藏其它系统。下载按钮仅在同源产品/平台的版本清单校验通过后指向实际文件；无版本、网络失败或 URL 异常时回到可用版本选择，不自动开始下载。

`macos-arm64` 是两个产品的新独立推荐渠道，版本取自各自桌面 package.json，沿用桌面版本号，但不会改写 Windows 渠道的推荐记录。新增 `/api/{ba|pa}/macos-arm64/latest.json` 和对应 DMG 下载路径。既有四个渠道、PA Windows 固定 `/api/latest`、Android 登录完成页及 App Links 路由保留。

macOS bundle 在本机 prepare 阶段只读挂载 DMG，核对产品 bundle ID、版本、ARM64 架构、Developer ID/Team ID、时间戳以及应用/daemon/DMG 签名；卸载挂载点后输出完整包与元数据。gpu11 的 publish 继续复算大小和 SHA-256，先原子发布不可变包，再原子替换该产品/平台推荐元数据。Linux 发布端信任受 SSH 保护的本机准备结果，不声称在 Linux 重新验证了 Apple 签名。

## 部署与验证

先备份 gpu11 的页面、发布器、本站 nginx 配置和现有四个清单，上传完整包并使用发布器发布。`nginx -t` 后 reload 新 macOS 路由，确认包可访问，再原子切换 HTML。失败时恢复页面和本站配置，不覆盖已有版本或改动其它服务。

核对公网六个版本清单和下载响应、两款新包的完整摘要及 Range 响应、原四个清单字节未变，验证 Mac/Windows/Android 推荐、手动选择、移动排版和异常清单。具体生产结果在执行后补充。自动更新与开机自启仍仅支持原 Windows 实现；本次不增加 macOS 自动更新或 Intel 包。

## 2026-10-27 线上验证

部署于 gpu11，站点根目录 `/srv/blade-downloads`，发布器 `/opt/blade-downloads/release.py`，本站配置 `/etc/nginx/conf.d/blade-downloads.conf`。原页面、发布器、nginx 配置与四个推荐清单已备份到 `/opt/blade-downloads/backups/download-page-6377510e5`。

`nginx -t` 与 reload 成功；reload 后首次就绪请求短暂返回 404，确认新 worker 的 macOS API 200 后才原子切换页面。六个公网清单及下载入口 Range 均通过；两款 Mac 包从公网完整流式读取后的大小、SHA-256 与本地签名包完全一致；原 Windows/Android 四个清单的 SHA-256 与部署前一致。`/api/latest` 和两个 Android 登录完成页仍可访问。

真实浏览器已确认 Mac 自动推荐个人助手、两产品的六个手动入口、个人助手优先、安装指南移除；390px 与 320px 无横向溢出。Windows/Android 推荐路径在本地模拟设备信息下验证，纯系统识别函数覆盖 12 种设备信息。静态发布工具离线测试 2/2，通过 Ruff 检查；macOS prepare 已对两个真实 DMG 执行挂载、签名、身份和架构检查。
