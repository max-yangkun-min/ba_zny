# 会话历史按需准备与运行配置去重设计（#4610 / #4611）

本文档说明 PR #4613 如何解决长会话中的两个实际问题：**每次发起运行都把大段相同配置重复写进历史文件（#4611）**，以及**准备新运行时把整份历史全部解析进 Python 内存（#4610）**。本文替代已关闭的预算治理方案（#4609），按当前分支实际代码编写。

---

## 1. 问题是什么

每次会话产生消息、工具结果或运行状态变化时，系统都会把记录按行追加到会话目录下的日志文件 `.blade/history/session.jsonl`（每行一条 JSON 记录）。在多轮长会话里，过去同时存在两处放大：

1. **落盘重复膨胀（#4611）**：每轮运行开始时，Go 执行器（runner）会写一条 `run_start` 记录，把当轮冻结的完整运行配置 `run_spec` 存下来。其中包含全量工具定义列表（`tools` 和 `tool_specs`）以及完整系统提示词（`system_prompt`）。同一会话连续多轮对话时，即使工具和提示词一字未改，这三份大字段也会随每条 `run_start` 原样重复落盘。
2. **准备阶段全量读入内存（#4610）**：用户每发一条新消息，Go 执行器正式开跑前都要先调 Python 服务的准备接口（`/api/internal/runner/prepare`），组装本轮要用的模型参数、工具列表、系统提示词和上下文增量。旧实现直接用通用历史读取器 `JsonlHistoryStore` 把整份 `session.jsonl` 一次性做完整 `json.loads` 解析，变成完整的 Python 字典/列表对象树驻留在进程缓存中——其中大量历史工具定义、旧助手长回复和已被覆盖的旧上下文，在“准备新一轮运行”时根本不会被消费。

---

## 2. 现有消费者到底需要读什么

梳理代码里所有读取 `session.jsonl`（尤其是 `run_start.run_spec`）的地方后，真实需求分成截然不同的三类：

| 消费场景 | 真正需要读取的内容 | 是否需要历史轮次的完整 `tools` / `tool_specs` / `system_prompt` |
| --- | --- | --- |
| **状态与控制查询**（运行状态、待答提问、后台任务通知、队列上下文、headless 结果校验、运行收尾 finalization、公开历史展示） | `run_id`、`mode`（模式）、`model`、`headless`、`start_reason`、`branch_tip`（当前对话分支末尾节点 ID）、`cwd`、`tool_names` 等控制字段 | **不需要**（公开历史接口还会主动过滤内部字段） |
| **正常新运行 / 续跑准备**（Python `prepare_run` 与子循环 `get_child_spec`） | ① 分支关系（`id`/`parent_id`/回退标记）与当前模式；② 当前分支最近一次有效运行的少量业务输入延续字段（如 `model`、`refs`、`plugin_context`）；③ 当前分支最后一条用户消息原文；④ 上下文模块（Context）各条目的可见状态与最新一版原始值。**本轮的工具定义和系统提示词是当场重新生成的** | **不需要** |
| **同一轮运行中断恢复 / 跨实例接力**（Go `owner.StartClaim` 的 `recover`/`resume`，以及 `ReadResume`） | 该次**未结束运行**启动时冻结的**完整 `run_spec`**，确保半途接手时使用的工具集合和系统提示词与前半段完全一致，不因中途外部配置变化而漂移 | **仅需要正在恢复的那一条运行**，不需要其他历史轮次 |

核心结论很清楚：**常规查询和准备只读取控制与少量业务输入字段；只有“恢复某一次未完成运行”才需要展开那一次的三大字段。** 过去让所有读取者为恢复场景一并解析全部历史配置，是磁盘和内存双双放大的根源。

---

## 3. 新方案怎么工作（数据流与单会话示例）

方案把写和读拆成两件配合但职责单一的事：**Go 写入时按内容去重三大字段** + **Python 准备时只建轻量目录、按文件偏移量回读真正选中的少数记录**。

### 3.1 写入与恢复：只把三大重复字段抽成按内容寻址的文件

- **写日志时（Go `Writer` 统一入口 `freezeRunSpecFields`）**：
  - 只处理 `kind == "run_start"` 的记录，且只抽取 `run_spec` 里的三个大字段：`tools`、`tool_specs`、`system_prompt`。其余所有控制和业务字段（`model`、`mode`、`branch_tip`、`tool_names`、未来新增未知字段等）原封不动留在行内的 `run_spec` 里（行大小仍取决于实际业务输入与附加字段，不做固定字节上限承诺）。
  - 每个大字段按 JSON 值规范化编码（保留数组顺序、数值字面量和未知键，消除对象键顺序差异）后计算 SHA-256 摘要，以 `<sha256>.json` 为文件名写入会话目录 `history/run-spec-fields/`。采用“写临时文件 → `fsync` → 原子改名 → 同步目录”的顺序，**确保文件落稳后才把引用写进 `session.jsonl`**。
  - 行内 `run_start` 记录新增顶层字段 `run_spec_fields: {"version": 1, "fields": {"tools": "<sha256>", ...}}`（这里的 `version: 1` 只是本地存储格式版本号，不涉及客户端或网络协议握手）。
- **普通读取时**：所有常规日志读取器保留精简后的 `run_spec` 原样返回，**绝不自动去磁盘展开三大字段**。运行收尾（`finalization`）生成的小型控制快照会去掉 `run_spec_fields` 标记；对外历史接口 `displayHistoryEntry` 也会过滤掉 `run_spec` 和 `run_spec_fields`。
- **中断恢复 / 接力时（Go `ResolveRunSpec`）**：仅当 `ReadResume` 或 `owner.StartClaim` 定位到目标 `run_id` 的那一条 `run_start` 时，才按 `run_spec_fields` 读取对应的三个 `<sha256>.json`、重新校验内容哈希与 JSON 类型，拼回完整 `run_spec`。旧会话里原本直接内联在行内的 `run_spec` 没有 `run_spec_fields`，原样兼容可读，无需在线迁移。

### 3.2 准备新运行：Python 窄元数据目录 + 按偏移量回读

Python 新增专供准备链路使用的 `PrepareHistoryStore`（模型消息组装与前端历史展示仍走原有的 `JsonlHistoryStore`，互不混用）：

1. **冷启动扫描建轻量目录**：逐行扫描 `session.jsonl`，使用已有的 `pydantic_core` 定义窄 Schema（`prepare_metadata.py`），在 Rust 层校验整行 JSON 语法合法性，但**只把分支/控制所需的少量小字段构造为 Python 字典**（大段消息正文、工具定义、上下文全文全部在解析期直接跳过，不生成 Python 对象），同时记下每条带 `id` 记录及每条 `run_start` 在文件中的字节位置 `(offset, length)`。目录内存占用按节点与控制记录数增长，不再持有大段消息正文与历史工具树。
2. **增量复用**：当日志只是正常往尾部追加时，`PrepareHistoryStore` 先校验旧前缀长度的内容摘要未变，直接复用已缓存的节点目录，只解析新增尾部字节。
3. **选定目标后再按偏移量回读正文**：
   - **延续输入字段**：先用轻量目录跑原有的分支归属算法 `_branch_run_spec` 选出目标 `run_start`，再按它记录的 `(offset, length)` 回到文件单行提取 `ChatInput` 允许继承的白名单字段。
   - **最后一条用户消息**：从原始分支链（而非压缩后的摘要节点）倒序找到最后一条用户消息，仅对这一条按偏移量读回完整内容并处理外部大文本引用。
   - **上下文历史状态（Context）**：在无正文的轻量目录上直接调用原有的折叠函数 `ContextBuilder._fold_context_entries`（在窄元数据中用空串占位区分 `full_content` 是“有值”、“显式为 `null`”还是“字段缺失”），算出对话压缩（compaction）后哪些上下文对模型仍可见；再按需回到文件读取每个上下文条目最新一次的原始完整记录（避免把压缩生成的虚拟快照误当原始基线）。子循环（child）准备时进一步只读取 `agent-identity` 和 `topic-asset-references` 两项根上下文。

### 3.3 一条具体会话的流转示例

假设用户在会话 `s1` 中使用同一套工具连续对话两轮，并在第 2 轮中途触发恢复：

1. **第 1 轮启动**：Go 写入 `run_start(run_id="r1")`。先把 `tools`、`tool_specs`、`system_prompt` 落盘为 `history/run-spec-fields/` 下的 3 个 `<sha256>.json` 文件，`session.jsonl` 行内只保留控制/业务输入字段和这 3 个哈希引用。
2. **第 2 轮准备（正常续跑）**：Python `prepare_run` 通过 `PrepareHistoryStore` 扫描 `session.jsonl`，选出 `r1` 后只按偏移量读回 `r1` 的 `model`/`refs` 等延续字段、第 1 轮用户消息和最新上下文条目，当场重新组装第 2 轮的提示词与工具，全程不读取 `run-spec-fields/` 下的历史工具文件，也不把历史大字段载入内存。
3. **第 2 轮启动**：工具和系统提示词未变，算出的 3 个 SHA-256 与第 1 轮相同，磁盘上**仍只有那 3 个文件**，`session.jsonl` 只新增一行不含三大字段正文的 `run_start(run_id="r2")`。
4. **第 2 轮中断恢复**：新执行器接管 `r2` 时，`owner.StartClaim` 调 `ResolveRunSpec` 仅把 `r2` 引用的 3 个文件读出并校验哈希，精确还原 `r2` 启动时的完整配置；且该步放在抢占租约（lease）、写 `run_recovered` 标记和确认消费队列（ACK）**之前**——万一文件缺失或损坏，直接报错退出，队列任务仍保留可重试状态，不会静默吞掉任务或改用当前新配置顶替。

---

## 4. 为什么这些保护机制省不掉

### 4.1 编码错误与解析深度边界（不静默跳行选错旧记录）
旧 `JsonlHistoryStore` 会跳过损坏的普通 JSON 行，但对整行非法 UTF-8 字节报错，且仅容忍文件最末尾尚未写完的半截 UTF-8 字符。`PrepareHistoryStore` 严格对齐这一边界。此外，`pydantic_core` 窄解析器的 JSON 嵌套层数上限低于标准库 `json.loads`：一旦遇到合法但超深嵌套的记录（如极端深层 JSON Schema），**明确抛错终止准备**，既不静默跳过该行（否则会错误回退选到更早的旧 `run_start` 或旧用户消息），也不退回全量 `json.loads` 把大对象重新塞进内存。

### 4.2 根运行（Root）与子循环（Child）的并发版本栅栏
Python 准备期间会在不持历史写锁的情况下去拉取外部业务上下文；这期间会话历史可能被并发回退（rewind）、截断（truncate）甚至原地同尺寸改写（仅靠文件大小和修改时间 `mtime` 无法排除同时间戳粒度内的等长改写，仅靠递增序号 `log_seq` 也无法覆盖无 ID 控制记录或文件替换）。因此：
- **Root 准备采用全文件 SHA-256 严格比对**：Python 准备结束返回前复核整份 `session.jsonl` 未变，并把摘要作为 `history_version` 带给 Go；Go 在 `admit` 拿到历史写锁后再调 `ValidatePrepareVersion` 比对一次全文件 SHA-256，不一致则拒绝提交本次 `run_start`。
- **Child 准备采用固定前缀校验（`allow_append=True`）**：子 Agent 在父运行已持有会话期间做准备，此时并行的兄弟工具向 `session.jsonl` 尾部追加输出是合法常态。因此子查询启动时先刷到最新日志位置，随后只锁死“文件身份（`st_dev`/`st_ino`）+ 初始读取长度 + 该前缀的 SHA-256”：允许尾部继续追加，但一旦发生文件替换、截断或前缀内容改写立即拒绝。Root 的准入校验绝不放宽为前缀校验。

### 4.3 导入与导出的引用完整性
- **会话导出（Go `export_history_snapshot.go` 与 Python `_session_import_export.py`）**：导出不能在整个下载流期间锁死会话写入；而目录遍历按字典序会先扫 `run-spec-fields/` 再扫 `session.jsonl`，若期间恰好新开一轮运行，归档里的 `session.jsonl` 就会引用一个未被打进压缩包的新 `<sha256>.json`。因此导出在发响应头前先把当前长度的 `session.jsonl`（及 `subagents/*.jsonl`）复制到临时文件（前后比对同长度 SHA-256 防止复制期间被改写，并裁掉末尾未写完的半行），再扫描该固定前缀收集所有被引用的 `run-spec-fields/<sha256>.json` 补齐进导出列表（同时跳过 `.image-*.tmp` 未发布临时文件）。
- **会话导入（Go `ImportArchive` / `ImportHistory`）**：先落盘并逐个校验 `run-spec-fields/<sha256>.json` 的哈希与合法 JSON，再校验根日志和所有 `subagents/agent-*.jsonl`（含非活动分支）中的全部引用都能完整解析，最后对引用字段执行与旧内联历史一致的会话图片路径重绑定并重新生成内容引用。

> **运维与备份注意**：从本版本起，单拷一份 `session.jsonl` 已不足以完整恢复未结束运行或通过导入校验；离线备份、迁移和排查复制必须保留整个 `.blade/history/` 目录（含 `run-spec-fields/`、`media/`、`tool-results/`、`subagents/`）。尚未升级的旧版程序不识别 `run_spec_fields`，回滚版本前必须离线处理含新引用的会话，不能直接用旧程序接管写入。

---

## 5. 实测收益、性能代价与明确不做的事

本地同输入基准测试（macOS arm64，Python 3.12，合成 100 / 1000 个串联运行、重复工具与系统提示词，详见基准报告 `blade-history-projection-benchmark-20261117.md`）：

| 场景（`_read_run_input` 整段 helper 实测口径） | 基线实现 | 当前实现 | 说明 |
| --- | ---: | ---: | --- |
| 10.09MB，单线程首次（冷目录） | 37.85ms | 42.36ms | 进程峰值 RSS `254.54MB → 191.02MB` |
| 10.09MB，单线程热缓存中位 | 1.42ms | 8.55ms | 热路径仍做全文件字节哈希校验 |
| 100.94MB，单线程首次（冷目录） | 312.16ms | **244.21ms** | 进程峰值 RSS **`865.85MB → 192.25MB`**（核心收益） |
| 100.94MB，单线程热缓存中位 | 10.61ms | **74.45ms** | 整段 helper 热读退化，含全文件字节哈希校验代价 |
| 10.09MB，同 `SessionManager` 8 线程冷请求总耗时 | 42.16ms | **218.33ms** | 整段 8 线程冷未命中并发构建与校验总耗时 |

- **落盘去重验证**：`TestFrozenRunFieldsShareContentAndResolveExactRun` 验证测试形状下连续 30 次写入相同三大字段仅产生 3 个内容文件，`session.jsonl` 小于 `45,000B`，且指定运行恢复后逐字段完全一致。
- **口径边界**：上表均为本地合成形状下 `_read_run_input` 整段实测值，未做子步骤耗时拆分，也不含外部上下文拉取、Go 准入校验、网络与模型推理耗时，**不能外推承诺线上聊天延迟（p95）或生产容器整体内存降幅**。Windows 分支仅完成 Win32 API 契约模拟测试，尚未在原生 Windows 机器实测。
- **本次明确不做**：
  - 不对 `loop_started.loop_spec` 及其 `parent_history_snapshot` 做三字段拆分；
  - 不引入未引用 `<sha256>.json` 文件的自动垃圾回收（GC）；
  - 不在线迁移存量旧会话，不改动图片缓存策略，不改动客户端/SDK 协议。

---

## 6. 待决定的简化与审查跟进项（独立代码审查记录，当前尚未改动或批准）

以下为独立代码审查在源码中确认的冗余开销、静态风险与待定收敛方向（当前代码仍保持上述第 3～5 节实现，下列替代方案均待评估拍板）：

1. **Python 无生产入口的旧导出路径评估删减，与生产项目导出的并发边界独立核查**：
   - **可评估删减的无入口代码（约 255 行）**：正式单会话导出路由 `/api/sessions/{session_id}/export` 早已切流至 Go（`ba/internal/server/export_share.go`）。Python `_session_import_export.py` 中的 zip 导出辅助函数（`build_session_export_response` / `_pin_export_history`）、新模块 `host/src/blade_agent/host/sessions/frozen_fields.py`（其中 `resolve_frozen_run_spec` 全仓无生产调用）及 `history_guard_windows.py:read_history_file` 在当前生产路由中均无调用入口。
   - **需单独核查的生产项目导出边界**：仍在生产使用的项目导出 `_project_import_export.py:_add_dir_to_tar` 直接遍历打包会话 `.blade/history` 目录，既未过滤 `run-spec-fields/.image-*.tmp`，也未像单会话导出那样固定日志前缀并补齐 `run-spec-fields/` 引用闭包。**仅忽略 `.tmp` 临时文件并不足以保证并发写入下项目归档的历史引用完整**，需单独核定项目导出在运行态会话上的并发一致性方案。
2. **Python 准备链路的源码确认冗余扫描与并发缓存静态风险**：
   - **源码确认的重复扫描成本**：`SessionManager.prepare_history_store`（`manager.py:817, 826-829`）在 `load()` 计算摘要后会再次全量 `validate()`；`PrepareHistoryStore` 的 `@runner_read def validate_read`（`prepare_history.py:157-168`）因与 `prepare_history_store` 缓存键独立，在请求首次读取字段时会再触发一次全文件 SHA-256，而同次 `runner_read_scope` 内读后的第二次调用则命中缓存变为空操作（第 5 节的 `74.45ms` 与 `218.33ms` 为整段实测值，尚未通过分段剖析量化上述重复扫描各自的具体占比）。
   - **静态分析确认的并发重试风险（尚未动态复现）**：`manager.py:832` 在多线程同时填充缓存时因 `is not cached` 丢弃已校验通过的 `store` 并重试；静态推导下，若 ≥4 个子循环并发执行 `allow_append=True` 且恰好交错发生兄弟工具追加，存在耗尽 `range(3)` 重试而误抛 `RuntimeError` 的风险。此外，`internal_runner.py:933`（`call_platform_tool`）在 `effective_mode` 为空时仍调用旧 `session_manager.get_mode` 加载完整 `JsonlHistoryStore`。
   - **收敛前提边界（待评估，未批准直接弱化为 `fstat`）**：单独依赖 `fstat`（`st_dev`/`st_ino`/`st_size`/`st_mtime_ns`）**无法检测同 inode、同大小、同时间戳粒度内的原地内容改写**。任何减少重复 SHA-256 扫描的改动，都必须明确保留按偏移量读取与请求返回/准入边界的内容一致性保证。
3. **Go 导入与日常追加的重复校验收敛（须保留任意嵌套结构的图片重绑定）**：
   - 源码确认 `ImportHistory`（`import_history.go:39, 71`）在 `ImportAsset` 校验过唯一文件后，仍按每条 `run_start` 重复展开、重编码并逐行执行 `syncRootDir` 目录同步；日常 `freezeRunSpecFields`（`run_spec_fields.go:173, 188`）在内容文件已存在时也会重读文件并无条件同步目录。
   - 若后续改为按唯一 `(field, digest)` 集合去重处理、且仅在新建文件时同步目录，**必须继续保留冻结字段内部（含任意嵌套对象/数组或未来未知字段）可能存在的结构化图片引用重绑定语义**，不能基于“大概率无图片”的假设跳过重绑定检查。
4. **待验证的后续优化设想**：`prepare_metadata.py` 的 `_Record` 可评估统一为 `pydantic_core.SchemaValidator(typed_dict_schema)` 以减少每行 `BaseModel` 构造与 `model_dump`；Python 进程内热复核是否可结合 `xxh3_128` 与缓存的 `sha256` `history_version` 也仅作为**未实测的待验证方案**，前提是严格证明不破坏同尺寸改写检测及与 Go `ValidatePrepareVersion` 内容版本的一一对应，当前不做任何耗时承诺。
