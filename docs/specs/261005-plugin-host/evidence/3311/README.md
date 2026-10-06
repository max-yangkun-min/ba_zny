# #3311 box 联合验收

2026-10-05 20:01–20:20（北京时间），冻结实现提交 `ec433e37e65b47863c8a775d4e06cb2933b6529e`。真实 Hub/OAuth/PG/Redis/Go runner/降权 Plugin Host/浏览器，模拟 LLM 和派车、图片客户接口。平台源码只读挂载，新 Go 二进制随提交构建；验收镜像是本地镜像，其 SHA256 ID 见 [机器记录](facts.json)，没有发布 registry 制品。本记录不代替部署 PR #140 的正式镜像验收。

| 用户操作 | 实际结果 | 证据 |
| --- | --- | --- |
| 管理员在真实能力中心上传、安装四包，另一用户也安装 | Hub upload 200 / install 204；平台目录可见 | 仓库外 `hub-api.json`，本记录包摘要 |
| 会话上传 policy.md，经知识库插件导入并 @ 差旅制度 | 首个模型请求含全文；回答 600 元及 [1] | [Web 原文](web-citation.jpg)、first_round_context |
| 默认 ChatView SDK 选择条目、提问、点原文 | 通过共享插件 refs/evidence | [SDK](sdk-citation.jpg) |
| 扩展实际聊天组件新会话 @、首轮检索、刷新 | 首轮全文、[1] 与原文一致 | [扩展](extension-fresh-citation.jpg)；本次没有使用原生扩展工具栏 |
| 通讯录 @ 张晓明、首轮问答引用 | 直接复用同一个通道 | [通讯录](contact-citation.jpg) |
| 回溯 before、恢复 turn_end、按原问题回放 | checkpoint API 200；真实回放原文一致 | [回放](replay-citation.jpg)、仓库外 replay-rewind.json |
| 只换知识库 1.1.0→1.2.0 包 | 新增 set_tag 和 search(tag)；财务返回 600，法务无命中 | 仓库外 baseline.json / upgrade.json；机器记录 before=after |
| 平台冻结过程中 | BA/runner/Host 镜像与 PID 不变；KB PID 3668407→3668470，其余插件 PID 不变；git diff 为空 | platform、artifacts_before、git_after_package_only_upgrade |
| 双用户派车账号、过期与图片全局 key | 用户隔离且共享同一进程；过期提示；客户接口收到新 key 的摘要 | 仓库外 business.json / customer trace |
| 修改 key 时旧请求等待 3 秒；崩溃与 Host 重启 | 在途完成、只换该插件；自动恢复；持久数据仍可检索 | 仓库外 business.json / upgrade.json |
| 智能体用会话文件生成 PPT | 文件卡、单页预览、下载；实际 PPTX 内含 600 元原文；另一用户下载 403 | [PPT](ppt-file-card.jpg)、ppt_download、history_artifacts |
| 禁公网后进行 SDK/扩展/通讯录检索 | 本地调用和原文正常；公共 egress 被验收 namespace 拒绝 | public_egress；不影响 main 网络 |
| 停用、卸载知识库并停止 Host，再刷新 | 仍能查看回答时原文；普通问答正常 | [卸载历史](uninstalled-host-down.jpg)、[普通聊天](ordinary-host-down.jpg) |
| 全部上传、HTTP 插件、问答、PPT、回放 | 两个临时用户的运行及停止沙盒容器均为 0 | zero_sandbox |
| 清理与恢复 | 临时 Hub 安装、OAuth 账号/组织、验收容器/网络和认证配置已移除；main PID/start 未变、healthy；box 锁已释放 | cleanup、main_before/main_after |

生产构建冷来源首页观察到 91 个本地 JS 分块，额外 1 个是部署原有的可选行为统计脚本；未加载 PDF worker、Plotly、Mermaid、Shiki、PPT 库等重能力。首页→技能冷切换保持同一外壳。产物递归闭包门禁 3.96 MB，总 dist 35.1 MB；完整浏览器资源清单保存在仓库外 `cold-home-assets.json`。直接查看 PPT 时加载对应预览是预期行为。

## 限制与未通过项

同组织两用户升级后，平台缓存一新一旧时 Host 的版本冲突保护令插件暂时不可用。刷新两人的已安装目录后恢复，本轮通过是在完成该同步后取得；不是“只上传后所有离线用户无操作立即生效”。现场记录补充到 #3324，正式验收需要把这个升级体验收好。

初始验收 Host 缺少 python-pptx，独立验收镜像补齐依赖后才冻结并重跑；该失败不算通过。一个旧模拟模型复用前轮引用、一个重新安装尚未启用就发送的预验也排除；最终扩展证据来自已就绪的新会话，模拟模型只读取本轮工具结果。

未验证：原生扩展工具栏、手机触屏、ARM、断网安装、正式原生镜像/生产防火墙、真实 LLM/客户接口、多网关/多 Host；AskUser/子智能体/首条 bootstrap 在本机真实 Go 进程及定向用例验证，没有补同一四包 box 组合。正式部署 #139/PR140 尚缺发布的 Host 制品。#3310 已按瓶颈定位和接线关闭，300 并发仍未达标，由 #3331 和 BIG #3301 跟踪；本记录不关闭 BIG。

平台没有 KB 专用表，因此没有删表迁移。旧 Hub 数据保留，导入由 #3315 确认。引用快照与插件数据保留；标签版只新增 SQLite 列，旧版包能够忽略该列。重启 Host 的在途请求以失败收尾，写操作不自动重放。

全部原始脱敏 JSON、两版包源码/zip 与工具脚本在 `plugins/3311-evidence/` 独立目录；本目录仅提交最小机器记录和截图，不提交 token、配置密钥或完整模型系统提示词。
