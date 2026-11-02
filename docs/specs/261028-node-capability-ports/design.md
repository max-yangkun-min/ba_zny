# BSS 节点能力通道：BA 实现边界

## 2026-11-01 重整范围确认

用户已明确软件工厂继续保留 BA 预览端口，本次统一入口收口针对内置浏览器、file-daemon、runtime/MCP 等平台组件。BA 预览端口及普通网页的完整编辑闭环是保留能力，不列入旧组件端口的删除清单。跨仓唯一需求出处为配套 BSS 分支 `docs/specs/260922-sandbox-service-extraction/node-capability-ports/requirement.md` 的“用户确认的收口边界”；此前实现记录保留其历史语境。

三项完成复核的唯一矩阵见配套BSS `review-audit-20261101.md` 的“逐项完成核对”。目前不能宣布整体完成：文件标签、列表消费与提交结果不明的接口已补齐并通过专项验收；实际工厂DOM/源码编辑闭环、跨BA内部端口身份、完整故障组合、性能及离线交付仍有未完成项。PR为Ready和既有CI成功均不替代这些条件。

## 旧执行适配层退出

生产入口只产生 BSS 规格，旧 TCP 环境已无生产者，但旧的文件、输出和取消测试仍通过该环境，无法证明 BSS 主链的约束。此次一起退出直连环境、TCP wire、RunSpec 地址字段，以及用 runner 全局密钥推导组件令牌的 Go/Python 代码和无人消费的 resolver。保留 BSS 文件/Exec 接口及精确实例的 runtime/MCP gRPC 流；公共帧处理和 MCP 包上传事务仍有真实消费者，不按旧文件名删除。

测试迁到实际消费的边界：

| 保留的约束 | 验证位置 |
| --- | --- |
| 准备身份与恢复、节点迁移后不重选实例 | 现有 lazy-start、handoff、MCP cluster binding 测试 |
| 附件/计划文件的 workspace root、读上限和分块字节 | BSS FileService 测试；路径及 root 到达准备的 CID |
| 文件快照内容、摘要、短读/断连/取消时清理 | BSS 文件流测试；旧私有 JSON 分块协议的字段断言随适配器退出 |
| MCP 包写入、commit 不确定性与 abort、标签编码、stdio 大参数 | 现有事务测试改走 BSS runtime gRPC |
| 命令输出上限、排空后终态、停止确认、结果不明时不重放 | BSS daemon/stream 两条分支及真实 Dispatcher 的 Bash/command/hook/BgBash |

输出边界须贯穿生产者：5MiB响应会先撞上gRPC默认4MiB上限，仅在BA接收后截断并不完整。`RunCommandRequest.max_output_bytes`现传到原daemon的同名参数，daemon排空输出并保留100KiB，`RunCommandResponse.truncated`将真实截断状态传回；接收侧继续复用`commandOutput`。真实5MiB命令及原CodeMode/断连/到期恢复组合69.18秒通过；失败反例与日志保留在`/tmp/bss-unified-rework-20261101/final-audit-*`。

[#4194](https://github.com/blade-hq/blade-agent/issues/4194) 的原文件主链缺口已由本文末节的统一写入契约承接：标签经 FileService 落入原有 xattr，工作区列表读回，提交丢应答保留结果不明。原始失败反例保留；本轮证据来自普通 FileService，不用 runtime/MCP 包事务测试替代。

现有 opt-in `TestCodeModeDockerPython` 改由 `BSS_LIVE_PREPARED_FILE` 接收真实 BSS 集成工具创建的隔离实例，测试本身不再构造 9225 映射或另一套服务端桥接。准备文件仅在私有测试目录内保存，实例由外层工具清理；原 Skill、编译器、真实 stdio、进程复用与取消断言保留。配套 BSS 既有集成入口通过 `BSS_QA_CODE_MODE_CLIENT_BIN` 复跑；具体命令见其 `docs/specs/261028-node-capability-ports/docker-acceptance.md`。

当前执行/工具/恢复/服务接口/鉴权包race通过，另在完整TypeScript依赖下验证执行、工具与CodeMode包race；Go全仓测试编译与vet、Python相关73项及ruff通过。两仓无overlay的实机组合71.10秒通过：CodeMode35.02秒完成319KB数据处理、进程复用及取消；随后新runner在控制面断连期间验证2MiB MCP包与文件/Bash，授权实际到期隔离并恢复同CID。测试资源首次漏带锁文件的失败另保留，未改产品等待期限或取消断言。此证据不替代OAuth/LLM软件工厂、容量或正式离线交付验收。

## 2026-11-01 HTTPS 根端口预览设计

用户继续授权后，按既有 BA Go 进程承接预览 TLS 的方案实施。应用继续从 `/` 运行，BSS 仍只提供固定入口，不新增网关进程、服务或平台归属状态。

协议取自同一可信平台 origin：`BLADE_PUBLIC_API_URL`、已发布的 agent endpoint、最后是已认证会话保存的访问 origin；开发环境沿用现有服务投影。Python 的 URL 生成和反向识别使用该 scheme，Go 的租约监听使用同一优先级。HTTPS 来源不能降级成 HTTP；租约恢复和证书轮换都不能另造端口/用户权威。

BA 默认从 `/etc/blade/preview-tls/tls.crt`、`tls.key` 读取部署方现有证书。可选 `BLADE_PREVIEW_TLS_CERT_FILE` / `BLADE_PREVIEW_TLS_KEY_FILE` 仅用于不同挂载布局，不是 HTTP 安装的必填项。部署器把专用 `configs/preview-tls` 目录只读挂进 BA；HTTP 安装不需要证书，HTTPS 安装复用其原有、覆盖平台访问主机名的完整证书链和私钥，不在线申请证书，也不把私钥交给 BSS 或用户容器。

证书在现有租约同步周期内校验、装载，TLS 握手只读取已加载的证书。公开 origin 缺失或配置无效时不创建明文入口。覆盖主机名、有效期和密钥匹配都须成立。续证尚未完整落盘时可继续使用仍有效的旧证书；不能把失效证书当成有效或切成明文。HTTPS 证书未就绪只影响相应预览，不影响 BA、Bash/文件、HTTP 预览或其他有效入口。失败的 acquire 仍通过原所有者检查的释放路由补偿，列表不发布不可用链接。

验证沿整条路径进行：Python URL/回读；实际 HTTPS listener 与 Secure Cookie；原应用根路径、资源与 WebSocket；平台凭据剥离和跨应用 Origin；证书缺失/错主机名、续证、已存在连接与租约归还；最后通过真实浏览器的 HTTPS 平台 iframe 验证混合内容问题关闭。自签 QA 证书只作为受信测试 CA 的 fixture，不进入产品或正式交付。

### 本轮 HTTPS 验证结果

Go 预览/代理非缓存 race 通过（2.515 秒）、对应 vet 通过；Python URL/反向识别 39 项通过，ruff 通过。回归覆盖可信来源优先级、无来源拒绝、真实客户端验证证书链和主机名、缺失/错主机名/过期证书、租约补偿及列表隐藏失效链接、证书热更新、更新中的有效旧证书、原 WebSocket 保持，以及拒绝伪造 forwarded-proto 的登录回跳。

247 的受限私有验收通过实际 BA TLS listener → BSS webpanel → 两套未改 base/HMR 的 Vite 8.1.4 和 API 应用：真实 Chromium 的 HTTPS 平台 iframe、Secure/HttpOnly Cookie、HTML/module/静态资源、SPA 刷新、WSS 热更新、另一应用不受影响、GET 与单次 POST 全部通过，控制台错误为空。QA 只显式信任该次证书的 SPKI，没有全局跳过证书错误；平台登录使用受控 fixture，不冒称实际 OAuth 全链验收。仅对随机 QA 用户执行容器/卷清理。

配套部署器 Linux/Windows 两套 Compose 渲染均确认专用证书目录为只读挂载；这里只验证模板渲染，没有安装或切换现场服务。正式容量与原生 ARM64/离线整包仍按配套任务验收。

### 正式审查状态

BA #4071 与 BSS #37 已转为 Ready for review、无合并冲突；BA 五个审查线程全部解决。BA 完整手动回归 [41283169300](https://github.com/blade-hq/blade-agent/actions/runs/41283169300) 在 `45307e9d0c9dfefd1cd8ae9334dadc876b191e65` 全部通过，包含六个 Python 分片、PostgreSQL、Go BA/CLI/browserd、前端、Windows 历史守卫和 SDK，以及相关交叉编译；后续本仓仅更新此文档，不改变执行源码。首次完整回归发现的共用 Provider 测试桩缺少现有清理接口，已统一对齐并保留失败记录，没有给生产代码添加兼容回退。BSS `cb80e62` 的五项云端检查全部通过。

正式 OCI 来源锁、完整 BA 进程/迁移组合、同条件容量对照、离线整包和原生 ARM64 仍是未完成的发布验收；本次转正不表示发布或上线。完整审查与可恢复状态见配套 BSS 的架构审查/机器摘要。

## 2026-11-01 整体审查与组件依赖收口

本轮重新获取 BA #4071、BSS #37 的全部 review、行内与会话评论，按预览入口、精确实例生命周期、runtime 协议及交付所有权整体检查；审查原文和复现日志保存在本机 `/tmp/bss-pr-readiness-20261101/`。集中结论与 BSS 侧的容器端口模型、投影恢复收口见配套 BSS 分支 `docs/specs/260922-sandbox-service-extraction/node-capability-ports/review-audit-20261101.md`。

为使同一配套分支能交付真实可用的 browserd，本轮将独立 #4124 的已验证启动/取消修复作为组件依赖合并进来；这取代此前“修复尚未包含在本分支”的记录，不代表 #4124 或本 PR 已合入 main。唯一源码冲突在 Chrome CLI 预热入口：保留本分支的带鉴权 Unix 通道，同时采用统一就绪方案的 30 秒外层预算，不恢复 TCP 旁路、不增加第二个 Chrome 控制者、不重放业务请求。

组合后的 browserd 全包 race 通过（22.028 秒）；BA 浏览器/沙盒/预览相关网关 race 通过（12.652 秒）；CLI 原有与 Unix 通道测试共 63 项通过（4.79 秒，显式启用 process/e2e，零跳过）。新回归追加到既有文件，真实 Unix HTTP 检查预热仍使用节点内 socket/令牌，只有原容器内 CDP 探测使用本机端口。整套组件重新构建与实际 BSS 组合验收另行记录，不能以这组测试替代。

后续继续授权已确定 HTTPS 无域名 Box 沿用 BA Go 的 TLS 入口，并将普通自动恢复限定为本节点标签实例；旧实例仅通过显式、精确 CID 的维护认领。相关实现与最新验证见本文顶部和配套 BSS 架构审查。转正式审查后手动触发完整 CI；正式来源、容量与离线交付仍逐项验收，不执行合入、tag、正式物料发布或现网切换。

本期依据用户已审核的 `260922-sandbox-service-extraction/node-capability-ports/`
需求、设计、任务，以及端口与反代 HTML 实施。本文记录 BA 源码的决策与验证，
不能将组件监听支持等同于整个迁移已经完成。

## 2026-10-28 起分阶段实施记录（历史）

以下保留各阶段当时的事实与待办，其中TCP适配、接线及R7状态已由本文顶部和配套BSS当前模块文档取代；不得把这些阶段记录当作当前交付清单。整体完成仍以R1—R7及任务清单的实际证据为准。

### 目标与职责

BA 与 Go runner 使用准备阶段确定的用户、节点、容器、代次和默认/临时任务身份，
访问所属 BSS 节点的固定入口。BSS 管理该实例的能力进程、连接与恢复。
不新增网关服务、隧道容器、部署角色或 BA Docker 管理能力。

```mermaid
flowchart LR
    BA[BA / Go runner] -->|现有节点固定入口| BSS[BSS 节点]
    BSS -->|原文件协议 UDS| File[blade daemon 文件监听]
    BSS -->|framed runtime UDS| Runtime[同一个 blade daemon 的运行时监听]
    BSS -->|HTTP / WebSocket over UDS| Browser[browserd]
```

文件与 runtime 是同一现有二进制的不同监听入口，不增加常驻部署单元。
控制面维护权威归属，BA 维护可丢弃的路由缓存；节点维护并续期限时运行授权。
本阶段监听改动不改变授权流程，也没有完成控制面故障降级。

### 监听与协议

| 入口 | 调用契约 | 鉴权与兼容 |
| --- | --- | --- |
| browserd `BROWSERD_SOCKET_PATH` | HTTP、WebSocket 共用 Unix listener | 复用原 token 中间件，UDS 不视为 TCP loopback；未注入时保留原 TCP 行为 |
| blade daemon `--runtime-sock` | 复用现有 framed runtime handler | 必须提供现有沙盒令牌；令牌从进程环境移除，避免传给子进程 |
| blade daemon `--sock` | 原文件请求/响应协议 | 请求 JSON、响应四字节长度前缀保持原样，不把 MCP 塞进该协议 |
| blade daemon `--tcp` | 兼容原运行时调用 | 当前阶段保留；后续新规格不以它作为 Unix 失败后的自动回退 |

新增监听参数由 BSS 内部组件管理器注入，不增加需要运营逐用户填写的配置项。
Unix 路径必须绝对；Linux 下完整路径限制为 100 字节；新 socket 权限为 0600。
拒绝覆盖普通文件、符号链接及仍在使用的 socket。仅对连接拒绝且再次核对 inode
一致的陈旧 socket 做清理。目录本身的实例隔离与可信挂载由 BSS 管理器负责。

文件与 runtime socket 不允许使用同一路径。runtime 连接沿用原多路请求、流式
输出、MCP 进程所有权与取消协议；关闭服务时关闭已接受的 runtime 连接。
用户命令不会因为更换监听方式而自动重放。

### 全链路消费者清单

| 消费者 | 当前实现 | 后续必须收口 |
| --- | --- | --- |
| Go runner `execution/mcp_binding.go` | 读取 `DaemonHostPort`、拼接 `PublishHost`、启动 9225 daemon | 改为节点 CapabilityService；移除 BA 手写启动脚本 |
| `execution/tcp.go`、`open.go` | runtime 多路 Call、prepare、execute、cancel、文件操作 | 保留调用语义，改为绑定单实例的能力会话 |
| `execution/mcp_stdio.go` | MCP open/write/close 与输出流 | 不能仅替换 Dial；连接关闭要释放所属 MCP 进程 |
| `execution/mcp_package.go` | 包分块写入、准备、执行 | 上传与执行使用同一默认/临时实例绑定 |
| Python `_grpc_browserd.py` | BA 注入 browserd，curl 9223 探活并启动进程 | 启动与恢复移交 BSS；节点 Unix 探活；BA 不读取节点私有 token |
| `_bss_mirror.py` | 按准备结果选择所属节点面板代理 | 继续保留节点/代次身份；禁止回退为本机地址 |
| `sandbox_service_provider.py` | 保存 browserd/mobiled 端口，解析端点 | 新浏览器能力不依赖端口字段；旧字段编号不重用 |
| blade browser CLI | 经 BA `/api/browser/*` 调用 | 保持用户调用方式，检查 BA 代理完整链路 |
| `_grpc_mobiled.py` | 独立 6410 手机能力 | 单独盘点，不能直接删除手机端口并宣称全能力已迁移 |
| 旧 Docker provider 与对应工具 | 仍有 9223/9225 映射逻辑 | 区分旧架构对照与 BSS 新链路，不重启或删除用户旧容器来掩盖遗漏 |

浏览器与 runtime 的实际能力进程仍在沙盒内部；取消宿主发布端口不等于删除这些进程。
本阶段只加入监听能力，未删除任何现有发布端口。

### 交付顺序与验收

1. 同步远端 main 后，在独立分支开发组件 UDS 监听，保留旧路径对照。
2. BSS 实现实例目录、Docker/DinD 双端可见性自检、组件管理器和桥接。
3. BA Python、Go runner 全部消费者切换；默认/临时、多用户、多会话验证。
4. 新规格取消目标宿主端口；旧容器在明确维护窗口保留数据重建。
5. 节点授权、控制面断线、迁移隔离与长流组合验收。
6. 相同负载、配额、节奏下比较旧 BA、当前 BSS 与新链路；不在正在使用的 55 重压。

当前验证：browserd HTTP/token/WebSocket Unix listener、文件/runtime 协议隔离、
runtime MCP stdio、流式命令与文件并发、命令取消和服务关闭。
这些测试使用真实本地 Unix socket，不代表真实 Chrome、远端 BSS、DinD 或性能验收。

有一项原有 `TestTextReadLargeFileBoundedRPC` 在 CPUQuota=150% 的 race 检测中
超过自身四秒读期限；同一配置下未修改的 main 也能复现。普通模式回归与新增
通道的定向 race 验证分别记录，不能把已有失败隐去或降低断言后宣布全量通过。

### 阶段二：runtime通道及实际消费者已接线

BSS增加受控`CapabilityService.OpenRuntime`；BA协议副本保存在
`ba/internal/runner/bsspb/capability.proto`，与BSS源契约仅Go包及来源注释不同。
在该目录使用`protoc --go_out=. --go_opt=paths=source_relative --go-grpc_out=.
--go-grpc_opt=paths=source_relative capability.proto`生成对应Go文件。

统一Client分离TCP/gRPC传输，业务Call、stdio、分块文件和插件包仍用原逻辑。
原TCP保持一次JSON编码且在写锁外；gRPC以明确枚举传输JSON参数，大结果按64KiB
片段重组，仍限8MiB。参数限1MiB，普通并发64，取消等控制请求另预留4个名额。
这些传输预算不代表已通过容量压测。

PreparedSandboxMCPBinding只消费已有准备结果。CodeMode、技能MCP和插件连接器
固定原容器、节点、代次，不再二次EnsureRunning、读取DaemonHostPort、拼PublishHost
或由BA启动9225。非BSS显式远程电脑模式保留其TCP适配，不是BSS错误时的回退。
组件令牌留在节点内，BA只使用准备结果中的服务凭据。

Ready后stream由Close持有，准备context结束不误杀MCP。回归覆盖准备节点固定、
默认/临时、大包上传与提交、stdio收发、取消及连接共享等边界。
真实容器和性能尚未验收，新BSS规格尚未自动启用，不能单独将本阶段BA部署到
仍使用legacy runtime的环境。

扩展server全包回归的两项managed Feishu用例在未修改main `b58f6f10c`也失败，
已独立记录为[issue #4049](https://github.com/blade-hq/blade-agent/issues/4049)。本期
execution/tools及server插件/MCP/连接器定向回归分别记录，未将全包失败报成通过。

### 阶段三：沙盒内 chrome 控制请求及心跳

浏览器链路还包含沙盒内部的 chrome CLI。其 browserd HTTP 请求统一经过
`_browserd_open`：显式配置 Unix socket 后使用标准库 HTTP over AF_UNIX，保留
方法、请求体、会话参数和 HTTP 错误语义；CDP 存活长连接同样连接该 socket。
每次连接读取组件凭据，不复用旧令牌，禁止代理和 HTTP 重定向，失败不回退 TCP。
Playwright→Chrome 的容器内部 CDP 路径保持不变。

以真实 Unix HTTP 服务验证控制请求、POST、令牌轮换、403/302、异常凭据、目标
限制、缺失 socket、心跳换代；与现有 CLI 测试合计 62 项通过。没有启动真实
Chrome、没有移除运行中容器端口；BSS 的组件交付、启动和容器切换仍待完成。

### 阶段四：Python BA 按实例传输标记移交 browserd 职责

BSS Lifecycle 响应新增 `capability_transport`（字段7），Lookup、EnsureCreated、
EnsureRunning 根据当前实例标签返回。Python provider 仅在明确 unix-v1 时跳过
browserd 注入/启动/探活与令牌读取，包含创建、复用与 force 路径；镜像继续使用
已准备的同一 BSS 路由与服务凭据，不向上游泄露组件令牌或推导宿主端口。
未知传输值拒绝，空值保留旧实例路径，不能用端口0推断模式。临时/非默认 provider
不解析默认用户浏览器。blade/langchain2cli/技能适配器等其他资产行为不在此改动中。

节点已实现镜像连接缺席时的私有 browserd 准备 gate，健康路径不加探活、用户请求
发出后不重放；但完整挂载、首次准备、普通容器 unix-v1 规格和离线交付尚未完成。
本阶段不能单独部署为完整端口收口版本，真实容器/Chrome与性能对照仍待验收。

### 2026-10-29：替换旧实现，取消双运行模式

本节取代上述阶段记录中的“保留旧 provider 源码/空传输兼容”安排。

- BA 已删除旧 DockerSandboxProvider 及容器创建、执行、回收、升级、浏览器/file-daemon 本机控制实现；不再导出旧 provider。公共结果/错误、资源偏好模型和仍使用的探针移入独立模块。
- 删除 Python Docker SDK 依赖、旧 SDK 线程池及统计包装。保留 sandbox support 线程池、原并发上限和 context 传播，不把资产/文件工作挪到聊天默认 executor。
- 应用发布已由 OS 管理，原本未被调用的本机 DeployManager 及构造注入删除；发布记录模型和现有端口可用性查询独立保留。Dockerfile 解析/校验不属于 Docker 容器管理，继续保留。
- 当前 BSS provider 只接受 unix-v1；旧容器维护迁移使用 BSS 原 Upgrade 流程，保留用户文件。旧架构性能基线来自冻结的历史提交和隔离环境，不靠在新生产代码中保留一套旧 provider。
- 手机依然由 BA 经 BSS 发布组件，与本期浏览器/runtime 收口分开。实机验收发现其 token 方法被错误地多传参数，已修正并补正常准备路径测试；不再仅测试“失败可降级”。

验证范围：本轮相关500余项Python回归、全仓测试收集/六分片、32个修改模块的原生编译。247另以禁止导入Docker SDK的后端源码执行真实BSS文件、Bash、file-daemon快速命令、技能、Chrome与后台进程身份探测。离线/arm64、完整模型业务会话、授权容灾和重度性能验收仍按BSS任务清单追踪。

### 2026-10-29：T33 路由缓存与已有绑定复用（阶段接线）

- Python 已准备的 provider 只比较本进程已知绑定，不再在每次取得会话运行环境时在线 resolve；缓存新鲜度到期和容量淘汰都不等于节点归属撤销。观察到更新代次时仍丢弃旧 provider；旧缓存不能否定更高代次的已准备实例。
- Go/Python 的路由新鲜度与节点运行授权分开：原两秒值只决定准备时是否刷新控制面；过期记录保留在原有有界容量中，控制面网络故障或 5xx 时可作为原节点寻址线索。未知用户没有旧记录则明确失败，401/403/归属冲突等非 5xx 拒绝及响应解析错误不会在该次解析中被旧路由掩盖。
- 保留原 HTTP 客户端超时、同用户 singleflight/Future 合并与取消语义；失败沿用不更新路由新鲜度，不延长节点授权，不重放任何命令，不换到另一节点或旧 Docker provider。新鲜度过期后仍保留代次高水位，迟到低代回复不能覆盖它。
- 节点仍必须校验调用凭据、当前容器/代次及授权。BA 缓存不是授权签发方，也没有增加后台运行授权续期器。当前为进程内阶段，BA 重启恢复规则与 BSS T34—T38 仍未完成，因此不能据此宣称控制面断线时完整业务已可用。
- 验证：Python 路由测试含真实 HTTP 场景 23 项通过；Go sandboxcluster race、server 与 execution 包 race 通过。同步到 main `c4216628380e77946602f20101d8d52f5e597b56`，唯一手动冲突保留内置知识库能力，并继续使用本分支经 BSS 的插件连接器。合入主线的提交钩子完成 13 个原生模块编译及工作区 TypeScript 检查。
- 热路径微基准在 55 的 2GiB/150%CPU 限额下，七轮每轮 20,000 次：旧暖缓存比较约 3.1—5.1µs/次，本地绑定比较约 1.7—2.3µs/次；只用于确认 Python 热路径没有引入同步网络/I/O，不代表原架构同条件压力对照或用户容量验收。


### Box 无域名预览地址（2026-10-30，已由下节根路径方案取代）

宿主机应用端口转发删除后，开发预览继续通过 BA 的会话代理进入所属 BSS，不能把用户带到宿主机的 21000。配置了应用域名时保留域名入口；无域名时仍使用 BA 的固定 HTTP 入口，不要求 DNS。

预览地址来源统一为：现有 BLADE_PUBLIC_API_URL、已发布 endpoints 的 agent 地址、最后为已认证会话记录的浏览器 origin。最后一种用于没有公共地址配置的 Box，保留原 scheme、主机与 BA 入口端口；不使用沙盒 CLI 请求的 Host，不猜 localhost 或 BSS 节点 IP。地址生成、端口上下文、登记与探活共用同一解析规则，剥去 /proxy/会话ID/端口 前缀后才存储应用路径。

读取会话 origin 使用既有 access-host 元数据，不新增表或第二份路由状态；异步入口通过线程执行读取，同步端口列表/探活保持既有线程池执行方式。该阶段曾在缺少 origin 时提供相对路径，现已由下节根路径方案取代；当前缺少平台入口时不伪造可访问地址。

验收包含 localhost、127.0.0.1、局域网 IP 和 IPv6 的非默认入口端口，申请 → 展示登记 → 端口快照路径保持一致；其他 origin、跨会话与未分配端口仍拒绝。单独确认 BA HTTP/WebSocket 预览及 Vite base 处理不依赖宿主机 21000。正式发布的独立应用端口不在本次修改范围。


### 根路径预览入口（用户确认，取代前述 Box 路径前缀方案）

用户明确要求生成应用不修改 Vite base、资源路径或 HMR 配置。无域名 Box 保留平台侧按需预览端口（localhost/IP:21000），BA 既有进程代理到用户所属 BSS 固定 HTTP 入口；BSS 节点不发布应用端口。有域名部署保留已有每应用子域入口。原 /proxy 路径作为现有域名反代的内部入口，不再向 Box 应用强制注入前缀，不再执行 base 试探或重放。

端口租约仍由现有 Python 租约业务和数据库维护；BA 只管理对应网络监听。申请/列表/归还 API 经 Go 原有路由表统一进入租约业务，Go 在成功结果返回前同步监听；runner 平台工具和公开 CLI 走同一处理器。只恢复本平台 host_id、合法端口、有现存归属会话的租约；项目租约从现有项目会话关联恢复，不新增持久表。恢复失败只影响对应预览，不导致 BA 启动失败。

监听复用现有身份验证、session/port 归属验证与 BSS 服务鉴权。平台凭据不传给应用。根路径鉴权失败跳回平台登录入口，不保留会指向应用自身的相对 /api/auth 链接。跨预览端口 Origin 不能以环境 Cookie 调用平台 API。端口归还/归属变更/退出关闭连接（包括已升级的 WebSocket），BA 重启按现存租约恢复，无轮流路由、无命令重放。

本段原先保留 HTTPS 部署契约待确认，现已由文首 2026-11-01 TLS 设计与实机验收取代：公开 origin 为 HTTPS 时由既有 BA Go 实际终止 TLS，部署器只读提供平台已有证书；HTTP 安装继续无需证书，不创建产品自签证书或关闭鉴权。

验收必须使用未设置 base 的真实 Vite：HTML、/@vite/client、模块、静态资源、前端路由刷新、WebSocket/HMR、双应用并发隔离，以及端口被占用、申请失败、归还关闭旧流、重启恢复、越权与凭据剥离。基础 HTTP 代理单测不能替代该验收。用 247 独立资源，不操作 218/249、不压测 55。


根端口恢复冲突时，申请操作返回该预览不可用；列表只清除失败条目的访问链接并附 `preview_error`，保留租约状态和其他正常条目。不覆盖已有宿主机服务、不把基础 BA/BSS 功能置为启动失败，也不向用户返回一个实际属于其他服务的链接。


2026-10-30 验证记录：312 项 Python 回归（含软件工厂预览登记、发布服务及源隔离）通过；Go 根预览/原代理、路由和平台 API 定向回归通过。247 上实际 BA 根监听 → 实际鉴权 BSS webpanel → 两个未设置 base 的 Vite 8.1.4 应用及 API 服务，真实 Chromium 验证 HTML、模块、资源、SPA 刷新、WebSocket CSS HMR、双应用隔离与 GET/单次 POST 全部通过，浏览器页面错误为零，整轮 13.54 秒。QA 只替换了 BA 的身份解析器为固定测试身份，不宣称已重跑完整 OAuth 登录或 LLM 软件工厂会话；BSS HTTP、实际容器和应用均为真链路。QA 源码覆盖层、依赖、二进制、截图与日志均不进入 PR。

2026-10-30 收尾回归：Go/race 的预览、路由生成、公开/runner 平台 API、浏览器和归属端口定向回归共 94 个顶层测试通过，零跳过。实际 PostgreSQL 16 执行从当前 Go 源码提取的租约查询，验证项目绑定、错误会话归属、不同平台 host_id 和不匹配用户；NULL 会话按 Go 扫描规则不恢复。原 route parity 测试的 stdout 捕获在输出增大后发生管道满阻塞，已取栈定位并修为并发排空，只涉及测试辅助函数。失败日志与首次取证保留，不把该失败冒称产品请求失败。以上仍不替代文档中的正式容量/性能和离线交付验收。

## 普通文件写入契约收口（2026-11-01）

内容和标签沿现有 FileService 写入同一精确 CID；标签使用已有文件 xattr，不建第二份存储。普通 Write 与 planning 的 workspace 写入均传递首包标签；无标签 Edit 保留原标签。节点挂载可见的 confined 写入和 daemon 写入都使用实际打开的文件描述符设置标签，避免写完后重新解析路径。

写入只在收完全部数据后派发。daemon 已接收写请求后不切换归档重写；归档回退仅在派发前选定，父目录先准备，CopyToContainer 仅调用一次，并保留已有 xattr。写入提交后的传输失败、无法确认的回执或字节数不匹配报告结果不明，不重放；鉴权、参数和 workspace 预检拒绝明确失败。流的接收失败关闭 pipe，driver 提前失败也必须关闭读端，避免上传者挂死。

验收穿过普通生产 FileService：多分片与空文件标签、无标签 Edit 保留、workspace/其他用户隔离、取消后不写、daemon 写入后断响应不归档重放、提交后丢 gRPC 应答的结果分类。MCP 包事务不代替这些断言。

入口核对发现工作区上传与 runner 写入各自编码 FileService 流，前者在 body 读取失败时未主动取消，并且提交结果分类不一致。本轮改为复用现有 execution 文件模块的同一个 `WriteSandboxFile` 原语（显式传入已准备的 client/CID/root）；原有两段流发送实现退出，不增加路由、所有者或重试。


本轮实现与专项验收：BA `e5b33915a`、`61ca3bc2d` 配套 BSS `57fc0f8`。真实 Docker 归档回退 2.90 秒通过；统一上传原语后的实际控制/SQLite/节点/Docker/BA CodeMode 组合 70.15 秒通过，CodeMode、原进程复用/取消、文件标签与无标签更新、5 MiB 输出、2 MiB MCP、503、到期隔离及同 CID 恢复均保留。组件来自固定 BA `e5b33915a` 干净源码，后续只改调用方/文档；不是正式发布 OCI。

受影响执行/工具/服务接口与 BSS driver/gRPC race、vet 通过；CLI 文件写入专项 race 21.827 秒、完整普通 daemon 测试 11.243 秒通过，Python 显式启用 process 后 118 项通过。受 CPUQuota=150% 限制的 CLI 全量 race 曾在未改动的大文本读取测试 4.19 秒超时，失败日志保留，未延长测试期限；不把专项成功说成那次全量 race 成功。


## 后续完整 review 的输入与身份收口与验收

新增两条 P1 的共同要求是保持迁移前的输入/实例边界，不能靠重试处理。大文本分页复用已有 `daemonrpc.ReadTextPage` 的流式页/校验和算法，把 BSS 分片适配成 Reader，保留单分片和有界页缓存，不再 `ReadFile(..., 0)` 堆积整文件。完整校验和仍须消费所有数据，不能早停冒充完整读取。

临时实例查询把 task_id 作为已有 Lookup 的只读选择器；Python 的冷查询、已准备实例复查和跨 worker 清理共用同一身份构造。节点生命周期与准入共用任务→类型解析，Ensure 方法拒绝只读选择器。查询不创建/启动实例，RemoveTemporary 继续携带观察到的精确 CID，后继实例仍由原比较检查保护，不新增猜名字或重放分支。


上述两项现由 BA `337be1f63`/`aa6e3748c`、BSS `217bb2e` 实现并通过专项/实机验收。旧代码 overlay 分别复现保留堆约 29 MiB 和误选默认 CID，新分页在 16 MiB 输入上观察约 2 MiB 保留堆。真实组合 81.23 秒验证运行/停止任务查询、精确清理与默认实例保留、实际 16 MiB 文件分页，以及既有 CodeMode/文件/输出/授权恢复。执行/工具和 lifecycle/gRPC race/vet、Python process 121 项通过；原生提交检查编译 3 个模块。

最新完整 CI 仍需按 head 核对。`c87e15a4f` 曾在 SDK 取消测试失败，对应既有主分支 [#3862](https://github.com/blade-hq/blade-agent/issues/3862)，`web/` 相对实际 base 无改动；保留失败，不在本 PR 增加前端补丁，也不把重跑成功当作该问题已解决。两条新 review 的实现通过不等于当前 head 外部终审或整体迁移验收完成。

最新 P2 [4436268667](https://github.com/blade-hq/blade-agent/pull/4071#discussion_r4436268667) 指出保留的手机隧道只打包 BA 本机架构，跨架构 BSS 会选不到二进制。沿用已有 browserd/CLI 的交付布局，mobiled 构建阶段同时输出 linux-amd64/linux-arm64，既有 COPY 和目的架构选择器消费；不更改 6410、手机协议或启动流程。交叉编译/ELF 选择只证明物料完整，不冒充原生 ARM64 手机整体验收。

## 2026-11-02 文件流 review 修正

`1c0b3018d` 的 review 发现二进制/PDF 与 Edit 的 `ReadFileStream` 仍有两个缺口：先把整文件写到 runner 临时盘，没有空间上限；只核对初始大小，等长写入可能产生混合内容。本节取代前文“文件流退出旧分块协议字段断言”的决定，不恢复 TCP 入口。

现有 BSS runtime 已允许 `read_file_chunk`，保留了原有大小、纳秒修改时间和完整 SHA-256 契约，因此直接复用该能力。读取从准备结果固定的节点、凭据和精确 CID 建立 runtime；首次仅接收一块与源文件摘要，后续由消费者按需拉取，每块不超过 256 KiB，不创建 BA 临时文件或重新解析 placement。后续块须携带并匹配初始大小与修改时间，最后一块向消费者暴露前核对完整摘要；即便修改时间伪装不变，等长混合字节也会因摘要不匹配被拒绝。

Edit 在完整读取成功前不能写回；PDF 转换继续消费同一 Reader 和源文件摘要。打开失败、取消、超时或 Close 释放此次 runtime，提前 Close 不读取余下内容。纯文本分页继续沿原有 FileService 流，不改变其校验和与有界分页算法；普通写入、MCP 包事务和端口路由不变。

现有文件流测试覆盖首块缺失字段、错误偏移/摘要/版本、等长改写、短读与断连、取消和提前关闭；BSS gRPC runtime 回归验证准备绑定、按需读取、1 TiB 源文件声明下仍只取首块、无本地落盘及连接释放。执行/工具包 race 已通过；真实节点验证另按测试输出记录，不以协议 mock 代替实机。

本轮 `go test -race ./internal/runner/execution ./internal/runner/tools -count=1` 与执行包 vet 通过。247 上当前源码编译的 opt-in `TestSandboxServiceLive` 在真实 BSS、Unix runtime 和 Docker 沙盒中 2.79 秒通过：实际 16 MiB 分块读取的完整摘要一致，打开后同大小原地改写被拒绝，既有文件标签、文本分页、Bash 与 5 MiB 输出预算断言保留。仅使用独立验收用户和 `/tmp` 文件；未更新正在运行的 BA/runner 镜像，未开始正式压测。

## 2026-11-02 资源配置归属（用户确认）

用户确认 CPU、内存、磁盘容量、PID 和磁盘 IO 均属于 BSS 的资源管理职责，BA 只保留每用户同时执行的会话上限。本节取代旧资源表单沿 BA 设置并转发容器参数的假设；不恢复 Docker provider，不向 EnsureRunning 增加另一份资源策略。问题是 BA 旧表单保存成功但 BSS 不消费这些值，不能通过继续展示无效输入项解决。

BA 设置页只读写 `max_active_sessions_per_user`。管理员接口拒绝旧容器资源字段和未知字段，混合请求整体拒绝，不出现部分保存后报错。运行时模型、启动与跨 worker 重载仅消费会话并发设置，同步管理员路由继续在线程池执行，不增加执行热路径的 RPC 或 IO。SDK、聊天流式/历史与 PA 输入消费链路未变；既有会话执行计数和等待回答不占额度的规则保留。

沿原偏好键保留并发数，保存时只更新该字段；历史容器字段留作原始记录，不返回为生效配置，也不自动导入 BSS。跨连接写入沿既有数据库 compare-and-set，避免覆盖并发更新。BSS 的实际策略为唯一来源，不把“职责归属”误写成“全部限制已实现”：CPU/内存由既有控制面策略与节点执行；磁盘 IO 来自执行节点配置；磁盘容量配额和 PID 硬限制当前未提供配置/执行能力。单节点未启用控制面时沿节点 CPU 配置，不能把控制面表单当成该模式已生效的证明。

定向验证：Python 管理员鉴权、旧字段拒绝、并发额度与跨 worker 重载等 65 项通过；前端设置/管理员页 12 项通过。实际 PostgreSQL 16 验证两个独立连接的并发数保存与读回、历史资源字段原样保留、混合资源写入拒绝且数据库/运行时不变；独立验证容器和 SSH 隧道已清理。以上不替代正式压测，未更新 247 运行镜像或重启用户沙盒。

### 预览申请后同步失败的补偿

当前 head 的后续 P2 指出：端口租约已提交，若整个监听同步查询失败，原代码直接返回 503，跳过了已有的单端口绑定失败补偿。现将同步错误也收口到同一个申请失败分支，继续沿原归属校验的 DELETE 尝试撤销此次租约；不重试分配、不增加租约存储。若用户服务已启动导致归还被拒绝，仍返回可操作的端口号与 `lease_retained`，不隐去该租约。列表或普通归还的同步失败保持原错误语义。

`go test -race ./internal/server -run TestRootPreview -count=1` 通过（1.308 秒）。新增用例在租约已存在后取消原请求，使真实 bindings 查询失败，断言补偿沿独立有界上下文保留原身份/端口；撤销成功时实际数据库无租约，归还冲突时返回保留端口。既有端口占用、TLS、原路径、WebSocket 与归还/恢复回归保留。
