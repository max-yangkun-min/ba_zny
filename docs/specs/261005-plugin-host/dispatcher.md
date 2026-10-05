# Go 插件调用（#3302）

## 用户行为与调用边界

用户安装并在会话启用插件后，下一轮目录显示一句简介和登录状态。目录走现有 Context contribution（稳定版本、`form=diff`、refresh），不改变三个固定工具的描述。`plugin:list / inspect / run` 在 root、child、续跑使用同一 Go dispatcher；inspect 才取工具定义，run 只接受 source、tool、arguments。

| 入口 | 身份与用途 | 当前授权 |
| --- | --- | --- |
| runner 固定工具 | 服务密钥 + PG 会话所有者；agent | 每次调用直接查 PG 的当前用户、组织、会话启用、安装摘要与配置 revision |
| 网页工具 | 网关 bearer 身份 + 会话所有者；web | 与 agent 相同；网页调用只开放 App-visible 工具 |
| Apps 卡片回调 | 原留档 source；web | 留档限定工具集合，再经过相同 Go 准入；刷新继续已有 request-id 防重复机制 |
| 会话 MCP | `session:<id>` | PG 所有权 + 当前私有来源/凭据文件；保留来源级 include_tools，URL 不作为可调用 ID |
| 后续实体/文件 | 服务端指定 purpose | 本项拒绝未声明用途；#3303/#3309 接入相同边界 |

安装授权保留现有“用户 Hub 安装 + 会话启用”语义。新增 `plugin_installation` 只记录组织、安装者、插件、摘要和服务端包缓存路径；Python 成功读取 Hub 安装名单后发布，实际卸载才删除，断网不推断卸载。现有 AccountSync 后台同步按当前摘要发布已选插件的服务器缓存包，升级后不用重新开关，不重建用户修改过的投影。摘要变化先清除旧包引用，准备完的新包按当前摘要发布。发布不能把过期下载覆盖到新安装记录。

## 三种运行位置

| 来源 | 唯一连接/进程所有者 | 升级与失败 |
| --- | --- | --- |
| URL-only HTTP / SSE | Go 网关；user/session/source/摘要/revision 分开连接 | 每次独立传可信 `_meta`；旧连接的在途请求完成，新调用用当前配置 |
| stdio | Go execution；专用沙盒 TCP 通道持有子进程组 | 在用户已有沙盒运行；全局或个人 revision/摘要变化先等待旧请求完成，结束旧进程再启动 |
| 扩展声明的 hosted HTTP | #3308 的 Host | 本项解析声明但显示“暂时不可用”，不将 loopback 当作 Host 授权；#3308 接 applied revision/generation 后使用签名 transport |

stdio 执行包通过已有分块文件通道复制到按摘要的独立目录，再在沙盒内受限解包、原子发布。会话内用户修改的资源投影保留；`PLUGIN_DATA` 沿用会话的插件数据目录。目录与可执行文件限定在包内，解包拒绝绝对路径、逃逸、链接与超限文件。daemon/本机运行环境不增加插件能力。

连接锁只管理创建和引用数，不串行等待不同用户的网络初始化。请求取消向 MCP 传递取消；失败连接等当前引用退出再关闭。空闲连接十分钟后释放，下一次从当前授权恢复。业务调用不自动重放；输出只保留 text/image/structuredContent 的既有语义、UTF-8 截断和图片预算。

## 规范、身份与展示

标准 1.0.0 的 manifest/mcp schema 内置，运行时不访问 schema 网站，不做 Blade SDK/Server 版本校验。未知扩展不赋予能力，坏 server 留局部不可用状态。外部请求沿用 URL/DNS/IP pinning、部署 allowlist 和无重定向策略；SSE 协议的消息端点只允许原服务的同一 origin，并继续使用原授权地址的 IP 策略。

每次工具/资源请求的可信 `_meta` 包含 `cn.com.bladeai.agent/user`、`session`、`credentials`、`credential_revision`、`files`，来自网关当前授权；arguments 中同名字段只是业务参数。配置密钥由 #3307 管理，网关不把 transport/private metadata 放入模型、卡片或历史；已知 secret 在文本结果打码，插件作者仍负责不输出变形后的密钥。stdio 的沙盒 root 可读取其进程环境，这是已有方案明确的限制。

展示身份来自当前 inspect 的工具定义，作为独立、类型化的 presentation 交给 runner。root/child 在 tool message 后写相同的 `tool_ui` 记录，流式与历史共用投影。Apps 只读取同一来源、工具声明的 `ui://` 资源，留档实际来源与 App-visible 工具集合；工具返回的来源/身份不能改写卡片授权。旧历史卡片的哈希别名仅在内部 Apps 回调转换，依据当前包声明重新计算来源；不读取旧运行脚本或冻结目录，转换后仍检查当前准入。

签名 header 覆盖 plugin/server、generation、HTTP method、原始 body 的 SHA-256、user/session、三十秒有效期和随机 nonce。Ed25519 私钥仅网关持有；验签器拒绝错误摘要、旧 generation、过期和 nonce 重放。#3308 接 Host 控制卷公钥与托管路由，#3309 接一次性文件凭据；本项不开放未验签的托管入口。

## Blade 发版升级与回退

新增安装表只加数据结构，不修改历史业务表或配置密文。升级镜像后，已有 Hub 安装在冷准备路径发布授权；PG 配置从 #3307 读取，缺失/过期显示待填写/已过期。旧 Home 配置不自动迁移。网关重启结束自身 MCP session/stdio 通道，下次调用从持久授权与缓存恢复；调用结果未知时提示先检查结果，不自动重放。Host 容器重启与 desired 恢复由 #3308 实现。

插件更新或配置改变后，下一次调用读取新 revision。stdio 在途完成后关闭旧进程，新版本使用原数据目录；包缓存和用户投影互不覆盖。退回上个镜像时新增表可以留在 PG，既有数据与缓存不被本项改写。插件升级失败只影响该插件，普通聊天与其他运行能力照常。

## 验证与范围

定向验证当前安装/停用/撤销、用户隔离、凭据更新、stdio 更新交替、进程断开释放、HTTP/SSE 连接、原始 body 签名、Apps 来源/刷新、结果限额和 root/child 留档。Python 新增冷 IO 均使用异步请求或 `to_thread`，移除旧热执行、目录投影和 Bash Apps enrichment。

box 验收见 [issue #3302](https://github.com/blade-hq/blade-agent/issues/3302) 与 [PR #3318](https://github.com/blade-hq/blade-agent/pull/3318)：真实 Hub/OAuth、双账号 HTTP、用户沙盒 stdio、凭据轮换与 Hub 升级交替、普通会话与子任务、三宿主消费链、Apps 流式/历史与回调、升级后自动恢复已通过；脱敏证据在 `~/artifacts/ph3302-evidence/`。验收容器和账号已清理，共享 main 状态未改变。

实际扩展共享聊天组件已验证，原生扩展安装与侧栏切换受浏览器工具限制未覆盖；真实外部客户、跨操作系统沙盒和生产镜像原生扩展全量运行未覆盖。本项不实现 Host daemon、配置存储、文件 token、@/引用 UI 或延迟启动沙盒。Host 完整生命周期由 #3308 验证。
