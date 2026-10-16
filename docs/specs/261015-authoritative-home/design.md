# 会话 HOME 一致性与发送恢复

关联：#3648。完整部署中，用户 HOME 只来自现有 Blade OS 身份解析；本地开发继续使用本地 HOME。会话 ID、历史、工作文件与冻结 Solution 包保持原位。

## 领域入口和覆盖面

SessionManager 接收 Engine 的用户 HOME 解析器。所有从用户 HOME 派生的工作目录、runtime 路径、沙盒路径转换统一通过 `resolve_user_home`，不再由进程缓存是否存在决定路径。Engine 复用已确认映射；配置 OS 时解析失败抛可重试错误，不创建 fallback。冷同步调用若位于 event loop，明确拒绝同步网络解析，调用方应先使用 async HOME 入口。

内部 runner 所有权校验完成后绑定 HOME，调用仍在线程池中执行。应用命令安装和后台命令恢复也在线程池读取路径，避免冷 worker 在 event loop 上解析 HOME。配置 GET/PATCH、内部 maintenance、REST/Socket.IO 提交、后台执行沿用已有 ensure HOME 与线程池边界；共享 SessionManager 兜住遗漏的路径派生入口。技能锁总是从已解析的权威目录派生。

Solution 读取缓存同时关联技能根与配置 revision，防止同一 worker 曾在 fallback 读到的缓存绕过权威目录检查。正常读取只使用权威路径，不长期双读。

## 受限恢复

已有会话加载冻结 Solution 和角色声明后，在权威技能目录的现有跨进程 mutation lock 内校验运行技能：

- 权威副本完整：立即使用，不因旧 fallback 阻断或覆盖。
- 权威目录不存在或为空、fallback 完整：复制整个运行副本（包括 `.sources.json`）到同文件系统 staging，校验后 rename 发布。原 fallback 保留作为备份；发布失败恢复原空目标。
- 权威目录非空但不完整：保留双方，报告具体目录冲突；不覆盖用户内容、不合并。
- fallback 不完整或含符号链接：保留双方，给出缺失/人工恢复诊断；不从 Hub 下载或从源包重建。

多进程恢复遵循同一个权威目标锁，后到者重新校验，完整时直接返回。进程中断前尚未发布的 staging 不会成为可见目标；fallback 保留，下一请求可重新完成恢复。

## PA 配置错误

仅把 422 中已识别的 Solution 快照/运行副本错误视为需要人工恢复的确定性阻塞；其他 422 和网络错误保留原重试行为。PA 在当前进程中记录阻塞及对应规则版本，同一版本后台轮询不再上传/PATCH/删除方案。规则变化或用户点击“重试发送”后重新查询配置。

快照向常规聊天暴露固定的业务错误提示和重试入口；不存储或展示可能包含 MCP 凭据的远端错误正文。连接状态独立于消息送达状态。原 command、prepared request/requestId 不变，恢复后使用已有投递幂等逻辑继续执行。进程重启后重新探测一次，不创建持久化配置状态机。

## 验证与范围

针对真实 bug 补回归：冷 worker、旧副本恢复、完整权威副本优先、冲突保留、发布失败回滚、多进程恢复、解析失败不落 fallback、event loop 线程边界，以及 PA 确定性阻塞/其他 422/手动恢复与原请求只投递一次。运行相关现有测试、PA 类型检查和生产构建。

真实 preview 的修复前后清单、首次 prepare、原会话发送以及分阶段计时必须在部署验证后补充。此 PR 不执行部署，也不把本地验证当成 preview 验收。未完成真实验收前保留 issue OPEN。

不修改模型、提示词业务流程、技能推荐、报告生成 latency，不增加部署环境变量，不迁移整个用户 HOME 或会话目录。

## 本地验收证据

- Python 相关回归：161 passed、2 skipped；另补跑后台沙盒与技能刷新相关回归 35 passed、1 skipped；其中进程用例单独用 `--run-process` 执行，三独立 worker 同时恢复，验证仅首个发布，后两个读取完整权威副本（1 passed，1.72s）。
- 应用命令冷 HOME、文件路由与 runner 输入回归：61 passed、1 skipped；冷解析不在 event loop。
- PA 全量测试：109 passed；包含同一确定性 422 连续处理三轮仅上传一次，手动恢复后使用原 prepared requestId，仅发送一次；既有其他 422 重试用例仍通过。
- PA 类型检查与生产构建通过；Python Ruff、core/server Pyright 与 `git diff --check` 通过。
- 模拟 OS 响应的线程边界计时：冷解析 0.533ms，100 次热映射平均 0.129ms，OS 解析调用仅一次且不在 event loop 线程。此数字只衡量本地线程调度与路径派生，不代表远端 OS 网络耗时。
- 真实 preview 多 worker prepare、现存分裂会话清单与原 command 投递尚未执行；需要部署本修复后补证据，不以 SQLite 或 mock 替代。

## 异步路径消费边界复查

两轮 review 暴露了相同的遗漏：统一解析器已经正确，但原来能靠 fallback 返回的同步路径方法仍被异步端点直接调用。为此扫描了 Host/Server AST 中所有异步函数的 `get_session_sandbox`、`sandbox_workspace_for_session`、`runtime_state_dir` 与 `sandbox_skill_root` 等直接调用，并检查间接 workspace context 调用。

统一规则是路径方法保持同步、解析仍归 SessionManager；异步消费者在线程池调用，不把 HOME 依赖塞进纯所有权检查或元数据查询。

| 消费链 | 处理 |
| --- | --- |
| 应用命令安装、后台恢复 | 路径与状态读取在线程池 |
| 技能发布 | 目录解析、文件存在校验与元数据读取合并在线程池 |
| 共享文件预览 | 异步 helper 复用完整同步 sandbox context helper 在线程池执行；绑定 owner HOME，但不向 viewer 暴露整个 HOME |
| Solution init、flow 技能定位、回放、规划收尾 | 路径/context 读取在线程池，冷调用与热调用采用相同边界 |
| 项目 workspace 通知、保存当前会话为项目 | workspace 读取在线程池 |
| 浏览器命令归属检查 | 已在线程池 lambda 内，不引入无关 HOME 依赖 |


### 间接包装层补查

进一步追踪同步包装函数的调用链：`deploy_to_blade_os → _resolve_deploy_source_dir → sandbox_workspace_for_session` 同样可能在冷 worker 上触发网络解析。应用发布的源目录解析现在线程池执行；`/root/...` 绝对目录先通过领域入口解析 HOME，再检查映射，避免解析过程中注册了 OS HOME 却继续使用先前空缓存选出的 `.root`。工作目录与绝对目录两种输入均有冷 HOME 回归。

其余间接链：用户沙盒命令、预热和匿名电脑清理均已先 await HOME；会话文件夹删除也已先绑定 HOME，并将默认目录读取放入线程池；应用命令的 display path 对已有 owner 会话不读取宿主 HOME。未把这些已绑定链路误作新增业务分支。

发布服务及配置/文件路由回归：261 passed、1 skipped；Ruff、Pyright 通过。此处只运行模拟服务的自动化测试，未执行实际部署。

## 恢复先于增量技能写入

路径绑定与技能树初始化是两个边界。仅将上传目录切到 OS HOME 不够：若上传先于下一次 prepare，会让原本可恢复的空目标变为非空，触发冲突保护。

Host 增加 `with_session_skills` / async 入口，在现有权威目标 mutation lock 内先读取、恢复冻结 Solution 技能树，再执行增量写入。上传、技能安装和插件技能投影共享该入口。底层 `run_session_skill_mutation` 仍是纯锁原语，供 Solution 整体替换、初始化与读取使用；不把修复前置变成阻断显式重置/整体替换的新守卫。

回归覆盖“旧会话的技能仅在 fallback，上传先于任何 prepare”：断言实际目标为 OS HOME，冻结文件、来源副本、`.sources.json` 和新上传内容均保留，清缓存后仍可读取 Solution。上传/锁/会话相关回归 118 passed、4 skipped，插件资源相关回归 116 passed、1 skipped；线程池与现有锁语义保持。

## 无声明技能树与注入回调

同一 `.blade/runtime/<sid>/skills` 布局中的用户技能，不以是否存在冻结 Solution 包决定是否保留。既有可读的无 Solution 声明记录、按镜像更新的内置方案，以及声明零项技能但有用户上传内容的方案，在权威目录为空且 fallback 有内容时，均先复制已有树。存在冻结声明时仍校验声明项；没有声明时不推断缺失项、不从 Hub 重建。非空且有效的权威内容继续优先，不与旧副本自动合并，不引入其它历史目录或格式兼容。

内置方案先保留旧运行树，再按既有内置版本规则更新托管技能，以保留用户技能。增量写入仍在同一锁内先完成上述恢复。

技能服务注入的 workspace/skill-root 回调也可能首次解析 HOME。使用、更新、MCP 工具列表与工具执行共用一次线程池上下文/目录解析；payload 阶段沿用既有 workspace 参数在线程池派生技能根，避免重新选择目录。回归分别覆盖技能已在 OS HOME 与仍在 fallback 的冷 worker，并读取实际冻结正文。

本地组合回归 212 passed、4 skipped；额外覆盖无声明、内置方案、零声明快照方案的首次 prepare/首次上传六种组合，均保留用户技能。此前技能服务专项 112 passed、2 skipped。实际部署验收仍待执行。


## 读取与目标根目录检查

`with_session_skills` 是已恢复技能树的统一读写边界：在同一目标锁内先准备/恢复，再执行统计、列表、刷新扫描或增量写入。读取不再依赖之后的 prepare 才显示已有用户技能；整体替换和初始化仍使用底层锁原语。

目标技能根的符号链接检查先于存在性、非空判断及文件校验，覆盖非空、空和悬空链接。已缓存 Solution 的正常读取也执行同一检查，防止 warm cache 绕过根目录检查。这里只检查实际使用的技能根，完整权威目录不会因无关旧 fallback 内容而被阻断。PA 识别统一的“运行技能不可用”诊断，保留固定业务提示和手动重试，不展示目录或远端正文。

回归：读取前恢复、根目录链接与 warm cache 等 Python 组合 268 passed、4 skipped；PA 全量 110 passed，类型检查通过；Ruff、Pyright 通过。模拟 OS 返回时最新计时：冷路径 0.506ms，热映射均值 0.130ms，包含锁、恢复准备与缓存读取的 ready scope 均值 0.329ms（100 次），OS 解析总共一次且在线程池。此数字不代表真实网络耗时。

技能统计只在恢复与本地扫描期间持锁，Hub 安装数量查询在同一 IO 线程中于锁外执行，避免 5 秒远端超时串行阻塞 prepare/上传。回归用另一线程在远端查询期间以零等待获取技能锁，验证锁已释放，不使用 sleep。

旧 MCP 适配器的工具发现也通过共享恢复边界完成本地 Skill 查找，远端工具发现仍在锁外。恢复函数返回是否实际发布新树，由 Host 在成功发布时显式清除 SkillRegistry 目录缓存，不依赖文件系统时间戳碰巧变化。覆盖已缓存空目录、首次 MCP 发现时仍只有 fallback 技能的场景；相关组合回归 175 passed、3 skipped，静态检查通过。

## 保留替换的自足约定

公共配置 PATCH 原本在准备阶段读取旧 Solution，但不能让保留替换方法依赖该前置调用。`_replace_session_solution_snapshot(preserve_user_skills=True)` 在当前锁内、任何 staging 复制之前读取/恢复旧树，并复用该旧 Solution 确定管理路径。既有无声明记录没有可推断的托管项，全部现存技能按用户内容保留；与新声明路径冲突时仍报错，不擅自删除。

| 操作 | 边界 |
| --- | --- |
| 读取和增量写入 | `with_session_skills` 恢复后在同一锁内执行 |
| 保留用户技能的整体替换 | 替换方法自身先恢复旧树，再 staging 与发布 |
| 显式不保留的重置或新会话初始化 | 保留底层原始锁与原子发布，不新增旧树可用性守卫 |

回归先验证修复前：有方案的公共 PATCH 两项通过，直接替换丢失用户技能，无声明 PATCH 无法推断管理路径。修复后快照/内置/无声明 × 公共 PATCH/直接替换六种组合均保留原用户技能、来源副本与新方案内容；相关组合 133 passed、3 skipped，Ruff、Pyright 通过。
