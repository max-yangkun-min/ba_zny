# 会话文件授权（#3309）

用户上传的合同可以交给插件处理；生成的 PPT 直接进入会话文件区，继续使用现有预览、下载和历史。

| 边界 | 实现 |
| --- | --- |
| 调用输入 | `plugin_run` 增加独立 `files:{read:[会话相对路径],write:产物文件名}`；最多 8 个输入、1 个输出，业务 arguments 原样校验。文件名只是建议名，输出放在网关生成的 `plugin-output/<随机调用ID>/`。 |
| 授权时点 | dispatcher 完成当前用户、插件和工具 schema 校验后签发；工具说明读取没有文件授权。仅插件来源支持，daemon 明确拒绝。 |
| 身份 | 随机 256 位 bearer token 绑定当前 owner/session/source/call/operation/path，凭 token 只能访问记录中的文件。调用结束、取消或 2 分钟到期即撤销；并发消费只有一次成功。 |
| 文件边界 | 输入仅当前会话工作区相对路径，拒绝 `..`、绝对路径、反斜线及全部后代 symlink；从平台的 workspace 或 `/opt/box/files` 根逐级 fd 相对打开会话根，再复用 workspace 的 fd 相对文件打开。平台根之外的自定义宿主路径不提供插件授权。输出路径由服务器选定；流式写入私有临时文件，成功后原子提交。每文件 64 MiB，不缓存整个文件到内存；下载固定为检查时的长度，中途读取失败或取消会断开响应，插件可以明确识别失败。 |
| 插件协议 | `_meta["cn.com.bladeai.agent/files"]` 提供 call_id、read/write 授权（url、token、path、max_bytes、expires_at）；GET 下载，PUT 上传原始文件体。令牌不进模型/历史。上传响应是 artifact descriptor；最终文件卡以网关实际收到的文件为准，忽略插件自称的文件路径。 |
| 网络 | URL 优先复用现有 `BLADE_SERVICE_AGENT_URL`，未配置时使用现有公网 `BLADE_AGENT_PORT`（默认 8020）与 `host.docker.internal`，不使用容器内 Go 的 18021，适用于用户沙盒/Host 的宿主网关别名。外部 HTTP 插件可按自己的网络配置替换 URL origin，保留路径与 token；不会从 arguments 接受 callback URL。无需新 Blade 环境变量。 |
| 历史 | 把实际上传文件变成现有 `workspace_changed`/`artifact` metadata，经 runner 写 JSONL；现有投影同时生成流式、刷新、回放的文件卡。 |
| 与 #3310 分工 | 安全文件操作全部复用 workspace.Resolver；性能项的 lazy execution 已复用相同 Resolver。这里不修改 sandbox lazy/mount 接线。 |

网关只有活动调用持有令牌；进程重启使全部旧授权失效，插件得到“文件授权已失效，请重新发起操作”。已提交文件随工作区持久保留，未完成上传由临时文件清理。没有数据库改表或迁移，回滚镜像保留已生成文件；插件重启、升级与在途等待由 #3308 管理。调用失败不自动重放。文件能力故障不影响普通聊天。

本项不实现 PPT 业务生成器、格式解析、daemon 文件服务或旧文件迁移。外部插件验收包放仓库外；Host 组合在 #3308 合并后补验。#3310（PR #3317）现已合并，本分支同步最新 main 后重跑关联 Go 定向验证，真实聊天零沙盒仍待联合验收。测试只覆盖真实隔离、原子消费、取消、限额与安全路径；不跑本机 Python 全量回归。

## 本次验证

| 场景 | 证据与结果 |
| --- | --- |
| 真实内网 Hub 发布/安装外部 HTTP 插件 | box 隔离 `ph3309-*` 容器，包 SHA256 `b25caac706e15b5b16ce6c0a7058f2d3d5efc5ed320c157a6e28cb0a491751fe`，预装 python-pptx 1.0.2；插件未挂用户文件卷。 |
| 两用户上传同名合同，插件读取并生成 PPT | 产品 upload API、可信 file meta、真实 HTTP GET/PUT 全链通过；两份 PPT 均可解析为一页，对应不同用户内容。跨用户认证下载 403。REST 阶段沙盒容器增加 0。最新目录边界修复后重复两用户调用均 200。 |
| 聊天流式、刷新与网关重启 | 模拟 LLM 只负责选工具，真实 runner、插件、浏览器和文件预览；完成后自动预览，刷新/网关重启后历史工具结果及 PPT 预览、下载入口仍可用。基线 Python run-spec 会预建沙盒，聊天零沙盒需 #3310 合并后验收。 |
| 隔离与失败 | macOS race、box Linux 六项回归通过：同用户不同会话/跨用户同名、16 并发一次成功、重复/过期/取消、穿越/后代及祖先 symlink/根目录替换、未完成上传/限额、伪造 artifact 与令牌回显脱敏。 |
| 定向检查 | workspace、sessionmcp、server、runner/serverapi、runner/tools、projections 六包测试及相关 go vet 通过。生成 nginx 路由与 Go parity 检查通过。未跑本机 Python 全量。SDK 原有定向测试因 worktree 未安装 vitest 未运行；本项没有前端代码改动。 |
| 环境恢复 | 临时 Hub 插件、OAuth 用户/组织、容器和网络全部删除；共享 box-ba PID 2141550、启动时间与健康状态均未改变，box 锁已释放。 |

原始脱敏证据在仓库外 `task-6/plugins/3309-evidence/`，浏览器截图 `task-6/plugins/3309-history-ppt.png`。未覆盖：#3308 Plugin Host 新旧进程交替、stdio、#3310 聊天零沙盒、知识库插件业务导入、实际切断公网、回放模式、多网关跨实例（授权 URL 必须回到签发实例；本实现只支持现有单 Go 网关拓扑）。本 PR 的外部 HTTP 文件协议已验收，后续组合按各自子项补验。
