# 交付记录

实现与完整闭环见 [PR #3935](https://github.com/blade-hq/blade-agent/pull/3935)，CI 与审查结果以该 PR 最终 head 为准。

## 已验证

- 中央入口原先 404；现已在 gpu11 部署 nginx 分发，公网 healthz 200，无发行包的渠道真实返回 503。
- Windows 共用更新器覆盖跨产品/平台拒绝、大小/摘要错误、预发布排序、取消清理；BA/PA 定向 76 项测试和全 workspace typecheck 通过。
- 真实 Electron 进程验证请求卡住仍可操作设置/暂停、退出取消请求。
- BA Android release 构建与 lint，PA debug 构建/单测/lint 和长期签名 release 构建通过。
- Android 15 模拟器：PA 登录弹窗、附件、预览隔离 3 项通过；BA 原生更新栏不遮挡网页操作 1 项通过。
- 模拟器安装原 BA 0.1.0，再覆盖安装 0.2.0 和 0.2.1 均成功；PA 正式包安装成功。
- BA Android 0.2.1（versionCode 3）和 PA Android 0.2.0（versionCode 2）已单独发布，公网重新下载的长度/SHA-256 与清单一致，Range 为 206。两端沿用既有 BladeAI 团队证书。
- 发布器拒绝版本倒退、损坏和已发布包替换；Windows CI 新增真实 NSIS 安装、覆盖安装、设置保留与 daemon 摘要校验。

Windows 安装包发布、四端最终公网清单、CI/审查和合并证据持续登记于 PR #3935，不在仓库复制动态状态。

## 验证边界

用户已明确没有 Windows/Android 真机，接受尽力验证。Windows 仍为未签名内部包；不宣称已验证真实账号登录、daemon 配对、开机自启或真机端到端升级。#3925 保留这些验收缺口。本期不发 BA/PA 服务版本。
