# 测试与门禁瘦身方案（本期交付）

围绕 #3565 的全项目范围审计，承接 #3567。用户明确希望默认 Python collection 净减少约 2000 个，由 7305 降到约 5300；首批净减 21 个属于初步清理；本轮实际删减与剩余差距以最终 collection 为准，不能把目标数量当作已完成。用户于 2026-10-14 接受当前删减范围并要求提 PR；约 2000 个及三次完整 CI 对比仍是主 issue 的未完成项，本 PR 不据此关闭主 issue。用户进一步明确优先减少测试总量与每次修改实际执行量，保持原有套件顺序、worker 和 runner 数。已经停止前端并行调度实验，`web/package.json` 的默认 test 命令不变。

## 执行范围与消费者

路径规则属于现有 workflow，不新增通用选择平台。Python 业务和共享 fixture 改动仍执行六片默认测试、独立串行例外与 PG；Python SDK 单独改动只执行 SDK 自身与四个实际导入消费者（152 个），不启动后端六片或 PG；纯 Go CLI/go.work/private-go 输入不再启动不消费它们的 Python 快速集合。Go 各模块保留已有门禁，Windows 保留实际安装包与历史锁互操作验证。

Web 按 client、React、Vue、preview、内置宿主、扩展、移动外壳和后端协议分开选择。移动外壳没有单测/build/typecheck 脚本，保留现有 lint 与自身依赖安装，不借此执行无关 Web/SDK 单测。共享 client 必须验证 React/Vue、Web、扩展及独立应用，共享 UI 必须验证 React/Web/扩展/Trade Advisor。内置 Web 不依赖 Vue，因此宿主改动不执行 Vue 或独立应用测试。协议检查消费 Python 类型生成器、Go 历史/加密实现和 Node SDK；纯后端改动不因此构建所有 UI。

依赖安装和构建按 pnpm 的真实 workspace 依赖闭包选择。五套单测按原顺序逐套执行，仅省略未受影响的套件。SDK 打包检查复用同一工作树已经构建的四个 SDK dist，开发者直接执行打包入口仍自动构建。PA/Trade Advisor 各自拥有检查与制品门禁，综合 Web 不重复构建它们；PA 的宿主构建和正式 Docker 镜像构建分别验证不同交付边界，保留。

| 修改范围 | 必须执行 | 无需执行 |
| --- | --- | --- |
| 内置 Web 页面 | Web 类型/单测/构建、首屏与 dist 检查 | Vue、PA、Trade Advisor、扩展、后端协议 |
| Vue SDK | Vue 单测、SDK 打包消费 | Web/扩展/React 单测、独立应用 |
| client SDK | 所有真实 SDK/宿主/应用消费者、协议、embed/React 18 | Python 业务全套 |
| 扩展宿主 | 扩展版本、离线单测、构建 | 五套 Web/SDK 单测、PA/TA |
| PA 或 TA | 对应独立应用门禁 | 综合 Web、另一个应用 |
| Python SDK | SDK 自身、服务端投影、会话配置、端到端与压力消费套件 | 无依赖的后端业务测试与 PG |
| Python 业务 | 六片、串行例外、lint/types/baseline、PG；协议输入另检查 | 无消费关系的 UI 构建 |
| Go CLI | CLI、Windows 及所命中的协议/互操作边界 | 六片 Python 快速测试与 PG |
| 文档 | 没有产品 gate 的路径正常跳过 | 全项目测试 |

required gate 要求每个已选择 job 成功，只有确实未选择的 job 允许 skipped。手动全量入口使用 `manual-ci`，不会冒充 PR 的 required `ci`。本次 workflow 改动触发完整回归，局部触发收益在后续普通修改中体现。

## 删除与保留

| 清理组 | 原断言及删除理由 | 保留的覆盖 |
| --- | --- | --- |
| LLM repair 随机大参数组 | 原 200 个同族扰动与 50 个重复幂等输入压缩为 15 个代表修复输入和 4 个幂等输入；不改变修复实现 | 13 个真实方言、真实 malformed JSON、引号/括号/截断边界；选择前后该实现观测到的 364 条分支一致，文件 collection 269→38 |
| 旧 Python HTML 格式器 | 当前 Go tool dispatcher 已拥有生成与处理；Python replay 使用已记录工具输出 | Go 真实 HTML 格式器与 fixture，Python 注册/协议约束仍保留，未将全部 wire 校验移到 Go |
| 五个 Python→Go 单测包装 | 直接再跑同名 Go 测试；Python 心跳只测 subprocess 自己，不是产品 event loop | Go 原有压缩、会话预留/停止与 workspace 并发测试；真正跨语言 wire 用例 |
| 旧 runner admitted binding | BSS 接管后 helper 无调用者，container_id/backlog 不再是当前执行绑定契约 | 跨 owner 请求拒绝、当前 Go/跨进程 checkpoint 的 history writer fencing、当前 daemon 身份边界 |
| 提示词逐句检查 | 固定业务方法与包管理器文案，调整文字就同步维护测试 | 工具名可见性、可用工具门控、Context 与 system prompt 分离、模式与 cwd |
| 重复 home AGENTS 注入 | 两个用例构造同样默认 None，验证同一链路 | home-only、home+workspace 顺序、沙盒/用户 Context 隔离 |
| 忽略目录常量 | 实际导出用例已覆盖目录和同名文件是否进入归档 | 真实归档与不可读快照的失败行为 |
| 默认部署端口比较 | 路由直接 import 同一常量，断言重复 import 恒等 | 端口遍历、范围校验、耗尽 409 |
| 准备超时常量比较 | 用例复制 supervisor 等待窗口，既不读取也不执行 supervisor | 原子 marker、准备超时/并发行为，Linux supervisor 信号与重启 |
| 五个手抄 browserd 重启脚本 | 测试自己拼出的 pkill/curl 命令，未调用产品；产品命令变了仍可通过，macOS 复制签名二进制又会被系统杀掉 | 当前 BSS `GrpcBrowserdController._start_process` 生成命令的版本/幂等/TERM→KILL 边界、真实探测→注入接线与 Go 录制退出回归 |
| 文档 reader 配置 | 环境变量直读、默认值和日志格式机械断言 | 实际 reader 路由、Docling import lookup、工具输出与日志边界 |

| 旧 Python 压缩执行器 | 生产入口 `Engine.run_manual_compaction` 已交给 Go；Python Compactor/Archiver/Summarizer 没有外部运行时调用者 | Go compaction 的真实压缩、回滚、取消、usage 顺序、单轮归档与手动压缩状态；Python 仍使用的 token estimate、Context folding、手动入口与跨语言 thinking wire |
| 旧 Python 计划 tracker | 没有创建与 start 调用者；测试手动创建已不参与执行循环的对象 | 当前 Go/历史计划状态、Python 仍在使用的 PLAN.yaml 校验、编号和历史提取 |
| 旧本地应用部署 | PublishService 不再调用 DeployManager，snapshot_workspace 和旧发布 manifest discovery 没有运行时调用者 | 当前 Blade OS 打包/部署、归档路径隔离、上线状态、市场 review claim/CAS、错误分类与归属校验 |
| 群聊/记忆底层重复 CRUD | API 测试调用真实 store，重复字段、创建/读取/更新/删除/序号与成员验证不再两层各跑一次 | API 的用户隔离与持久化行为；store 独有的分页邻接、跨房间序号、并发、评分淘汰、共享 override 和组合筛选 |
| 旧 Python Read 输出格式 | 当前 Go dispatcher 拥有 Read/Grep 的输出；Python replay 发出已保存结果，旧返回格式不被消费 | Go Read/document/PDF/text fixture；实际 Python 文档解析 endpoint、Sandbox 分页和写入/编辑副作用及回放元数据 |
| 退役 Docker/Local provider | 当前 Engine 只构造 SandboxServiceProvider；旧 provider 的直接执行、端口绑定、reaper、sleep/upgrade、IO limit 和 daemon 测试不再保护实际产品路径 | 当前 BSS provider 与 Go runner 门禁；仍在使用的 support thread、proxy 改写、CLI 路径发现、git identity、后台任务 registry；用 Local provider 作替身的当前业务测试 |
| 资产注入与 browserd | 旧 Docker 注入测试不再执行实际链路；重复摘要、缺失文件、mode 校验收敛到一次真实资产发布流程 | 直接执行 BSS 资产发布；内容相同跳过、变化/缺失写入、只读绑定权限容错；browserd 的四个版本/幂等/优雅终止回归迁移到当前 GrpcBrowserdController |
| 记忆 CRUD 与注入 | 同一 API 的十五个碎片化成功场景收敛为两个完整 HTTP 生命周期，减少重复 app/DB 启动；底层 injection 与 Coordinator 重复正例删除 | 真实持久化、disable/enable/delete 与组合筛选、分页、跨用户/技能隔离、共享 override、评分/淘汰/迁移 |
| 纯类型与声明约束 | dataclass JSON 自己 round-trip、frozenset 常量、Pydantic 字符串/list 长度没有业务逻辑 | 真正跨语言 wire、API ownership/字段注入限制、批量持久化与 scope/owner 规范化 |

不按 read_text/toContain 机械删除：样本文件、真实流式/历史 oracle、归档、离线 Skill 路由、Chrome select/bfcache 等真实事故仍有价值。Go 表驱动算法/协议用例、PG/SQLite、原生资源保留与 SDK 生命周期测试保留。

## 失败与准备成本

#3566 按当前行为修正 fixture：run_start 不再复制旧 run_spec；Go thinking 与 model 使用实际请求字段；skill 从会话技能快照路径加载；replay 比较实际模型内容及流式/历史 Context 的 id/name/content。启动 HTTP worker 失败应重启，Go/nginx 失败整体退出，终止需覆盖 replacement worker 和 runner 后代。

信号测试用隔离脚本副本跳过 TCP readiness，保留原监督/信号代码，避免固定端口与外部 `.env`。后台命令测试等待真实 child ready、TERM 接收和退出事件，替代长 sleep。#3327 的纯缓存用例使用 User 值对象，不再为缓存排序启动数据库；真实鉴权与用户 provision 用例保留。

原生提交检查只因真正构建输入全量重编译；改 CI wiring、local_check 或测试不再把 548 个模块全部重编。完整原生交付门禁保留。process 与兼容性入口继续实际运行，不用定期入口掩盖 PR 缺失。

## 验证与交付状态

- 同一工作环境重新收集 `ec34d7959` 的测试：7313 个；当前默认 collection：6260 个，净减少 1053 个（14.4%）。基准 worktree 的 `26c3c8b21` 仅给 CI 添加手动入口，测试与 ec34d7959 一致。对最早用户记录的 7305，净减少 1045 个；不能把两个基线混算。
- 每组变化均已逐文件统计：`~/artifacts/3565-ci-audit/final-collection-diff.json`。93 个测试文件的 collection 有变化，单个监督测试新增一个真实失败参数场景；未把旧用例迁入 skip 或循环来虚减数量。
- 本机 ruff、pyright（0 errors）、五份 workflow 的 actionlint 已通过；本批 provider/共享 helper/真实 browserd 回归相关验证 118 passed、3 skipped，记忆流程验证 77 passed。
- Python SDK 小范围真实运行 122 passed、30 skipped，共 152；这是按消费范围少跑的数量，不计入删除数量。
- required gate 的 37 个 success/skip/failure/cancelled 组合、19 组真实 picomatch 路径命中矩阵已通过。原生构建实际验证 548 个模块成功；Web/SDK/扩展的类型、构建、pack、离线与首屏检查已执行。
- 首次默认串行完整回归（6261 个）：5966 passed、295 skipped，438.28 秒。review 删除一个退役 process 用例后重新 clean 刷新（6260 个）：5965 passed、294 skipped、1 failed，409.26 秒；唯一失败是 OAuth 固定 /tmp 数据库被其他 worktree 的 migration revision 污染。该用例改用 tmp_path，整个 OAuth 文件串行 18 passed（2.17 秒），使用 --store-durations 实测更新这组耗时，随后 compact 与 --check 通过。保留失败日志，不把失败样本报成全绿。
- 最终六片为 [1041, 1042, 1044, 1044, 1044, 1044]，加独立串行例外精确覆盖 6260 个且无重复；串行例外单独补跑 1 passed。最终全量绿灯以当前 PR 的六片 CI 为准；本机耗时不作为 CI 平均提速声明。
- PR 的 Linux 快速/PG、定期 process、独立应用和 Windows 结果由线上 CI 验证；#3566 在真实 Linux process 通过前只关联、不关闭。
- 三次优化后同范围 CI 对比未完成；已有样本不能证明平均提速。本 PR 不宣称确定的 CI 加速百分比，不关闭 #3565。

本期不修改产品业务语义、部署、发版和并行度；不新增通用测试选择平台，不删除实际 Go/PG/原生/SDK 生命周期 gate。未完成的全项目量化验收仍由 #3565 跟踪。


## Review 与线上验证修正

- Linux helper 的默认目标改为当前两个 GNU find 用例，与 local_check 的非 Linux 排除项一致；旧文件路由目标也已经不存在，不继续保留。
- 按范围安装暴露 API 报告的环境依赖：`typeof fetch` 被展开为 DOM/Node 全局重载，完整安装还附加一个重复重载。报告保留源码中的 typeof 属性类型，完整/按范围安装均一致，不修改 SDK 实际公共类型。
- 真实 Linux process 暴露测试替身的 ps 命令行被默认宽度截断，长 checkout 路径使 nonce 不可见而误判进程已丢失。仅测试替身使用 `ps -ww` 检查完整身份，信号/完成仍是真实进程，37 个相关 Linux 用例通过。
- 最后一个旧 Docker persistent mutator 测试实际调用已退役的 reset/restart/upgrade stub，并期待旧错误文案；同时保留旧 reaper/replacement 行为，因此整体删除。当前 owner 拒绝、Go/history guard 与跨进程 checkpoint 仍保留。
- 当前 PR 的六片、PG、Go、Windows、React 18、embed 与独立应用首轮已通过；native 准备阶段的 Go 依赖网络故障仅针对该 job 重试一次。
- Scheduled slow 的 CLI/BA 静态告警为未修改代码的既有问题，独立记录 #3609；不为绿灯禁用规则。

- OAuth 查询 token 优先级断言保留，仅将固定 /tmp 数据库改为 tmp_path；真实 JWT/身份逻辑与产品迁移不变。


## Protocol-only 消费校验

第二轮 review 指出后端协议单独修改时 SDK client 只安装却未完整检查。现已让该路径选择 agent-client 单测，并执行按依赖闭包的类型检查、构建及 client API 报告；无需内置 Web/React/Vue/扩展构建。7 个真实 Bash 消费选择组合通过，包含 protocol-only、protocol+client 去重和宿主/扩展/Vue 组合，Actionlint 通过。此前当前 head 的 SDK client 检查、Web、完整 Linux process 均已通过；更新后仍需最新 CI 与 review。


## 根 lint 配置的消费边界

第三轮 review 指出 biome.json/eslint.config.mjs 单独修改会漏跑。现在显式匹配这两份配置，aggregate Web gate 执行 lint/Chrome compatibility lint；仅配置时选择根项目的检查依赖，UI 单测/类型/构建与 SDK pack 不运行。混合源码修改继续选择原消费链，未知源码且无消费者时仍报错。根目录现有 package/TS/workspace/lock/scripts 输入已核对，未增加其他运行时配置。

10 个真实 Bash 选择组合、两个实际 picomatch 配置路径、根项目 --filter . 仅匹配根自身以及 Actionlint 验证通过。前一提交 641f79c 的全部 PR CI 通过，707410b 的完整 Linux process 172 passed、5 skipped（192.25 秒）；本次仅修改 lint 选择与说明，不改变测试或产品代码。最新 head 的 CI/review 继续以 PR 记录为准。
