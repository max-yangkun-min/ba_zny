# BA Context 重构需求规格说明（#4436）

## 1. 背景

线上长会话采样（16,619 行 `session.jsonl`、单次模型请求 396 条消息 / 781,038 字符）暴露出五类上下文缺陷：
1. 慢压缩折叠保留 `[start_entry_id, end_entry_id]` 内的全部 `form == "diff"` 记录，孤儿补丁被拼入 `<compaction-summary>` 永生泄漏，且 `tokens_after` 预算漏算。
2. 快压缩（Fast Path）只折叠 `>= 1024B` 的 `tool` 结果，无法收敛历史被覆盖状态链与过期消息级大附件。
3. 受限能力会话仍注入无用沙盒/环境变量/目录与浏览器策略，`catalogObserver` 冷缓存未命中产生 `尚未确认 <-> sha256` 翻转，`lazytools/catalog` 将内部 `sha256` 暴露给模型。
4. 用户输入缺少冻结接收时间，PA `pa:input-time` 以英文 Git 补丁头逐轮制造 ~650 字符 diff 噪音；`skill-recommendations` 在后台事件与 0 命中时产生无意义注入。
5. 外部事件（飞书推送等）被二次 JSON 转义并硬编码“其余不通知、也不回复”反向控制文案，`push.ts` 缺省 `chat_type` 误标 `'p2p'`，PA 委派回执重复回传完整 `instruction`。

关联不变量：[#4132](https://github.com/blade-hq/blade-agent/issues/4132)（PA 主链路 I1–I5）；与在途 #4336（连接器权限与外发硬门禁）职责正交。

## 2. 功能与质量需求（EARS）

### R1：首次接收时间冻结与原生消息时间戳（C5）
- **WHEN** 用户消息、排队输入或外部事件到达最早业务接收边界（UI 发送、PA 入站记录、队列入队或网关接收）时，**THE SYSTEM SHALL** 首次冻结 `received_at` 与 `time_zone`，并在后续排队、重放、重试链路中保持不变；缺失时由服务端补默认 UTC 时间。
- **WHEN** runner 或 Python `ContextBuilder` 将历史或当轮输入投影为模型可见消息时，**THE SYSTEM SHALL** 为普通 `user` 输入前置冻结接收时间的时区感知 RFC3339 时间戳，为 `tool` 结果前置完成时间戳，多模态消息同步更新 `_image_part_indices`，并保持 UI 气泡无协议时间戳污染。
- **WHERE** 存量会话包含历史 `pa:input-time` 记录时，**THE SYSTEM SHALL** 按 `input_request_id` 读取已冻结时间，随后通过显式 `remove` 退役 `pa:input-time`。

### R2：三平面 Context Contributor 生命周期与精准门控（C1）
- **WHILE** UI、后端内置与第三方 SDK 三类 Context Contributor 并存时，**THE SYSTEM SHALL** 保持 `(loop_name, source_kind, source_key)` 统一身份与既有 `application-text:<id>` 兼容，区分 SDK 未携带（保持不变）、内置门控关闭（显式 `absent` 撤销旧状态）、显式 `remove`（持久 tombstone）与 `refs`/`topic_asset_refs` 解析失败（`clear_failed_selection` 清空旧选择）。
- **WHEN** 会话最终生效工具集不包含 `Bash`、`lazy_tool_search`/`lazy_tool_run` 等能力时，**THE SYSTEM SHALL** 裁剪对应 `system` 说明并让内置 Contributor 返回 `absent`。
- **WHEN** `skill-recommendations` 评估触发条件时，**THE SYSTEM SHALL** 仅在本人输入（`start_reason == "user"` 且 `input_kind` 为空或 `"user"`）且实际命中至少 1 个技能时注入推荐。
- **WHEN** `lazy_tool_catalog` 与 `sessionmcp` 生成模型可见目录文本时，**THE SYSTEM SHALL** 移除模型可见 `sha256` 字符串，并在冷未命中或空闲刷新期间保持上一已知摘要稳定，避免 `尚未确认` 假性翻转。

### R3：有界 `Snapshot + Change` 混合投影（C3）
- **WHEN** 状态类 Context 记录写入持久层时，**THE SYSTEM SHALL** 始终保存 `data.full_content`、`revision`、`baseline_revision` 与 `action`，且常态轮次保持只追加（Append-Only，既有 `replace_previous` 来源除外）。
- **IF** 来源显式声明 `update_format="diff"`、内容为多行文本、模型可见历史存在匹配基线 `revision`、渲染后增量 `< 0.75 * len(snapshot)` 且连续增量 `< 8` 次，**THEN THE SYSTEM SHALL** 向模型输出带简短 `@@` 定位锚点的 `<context_change>`（不含英文 `Refresh reason:` 头）；**OTHERWISE THE SYSTEM SHALL** 输出完整 `<context_snapshot>`。

### R4：双层压缩收敛与切点基线重建（C2、C4）
- **WHEN** 慢压缩折叠 `[start_entry_id, end_entry_id]` 区间（Go `FoldCompactionEntries` 与 Python `_apply_compaction_folding`）时，**THE SYSTEM SHALL** 停止透出区间内 `form == "diff"` 与 `forced_retry` 记录，改为在 `end_entry_id` 切点基于原始分支 `<= end_entry_id` 归约出的未撤销完整状态确定性暴露机器可读切点基线记录（远古缺失 `full_content` 的来源保留必要旧可见链），并确保 `rehydrateAfterCompaction` 不重复追加。
- **WHEN** 快压缩（Tier 1 Fast Folding）执行时，**THE SYSTEM SHALL** 按完整依赖链闭包隐藏保护窗口外已被覆盖的旧 `context` 状态链，并在会话启用可读文件工具（`Read`）时归档保护窗口外的超大工具结果与过期消息级大附件。
- **WHEN** 生成慢压缩摘要（单次、分块、再次缩短）及估算压缩后 token 预算时，**THE SYSTEM SHALL** 保留主人请求与外部事件的来源归属，并以完整请求口径（含 `system`、`tools`、切点基线与 `NormalizeMessages`）核算预算。

### R5：外部事件结构化信封、轻量来源护栏与 PA 瘦身（C6）
- **WHEN** 外部系统事件或外部附属上下文注入模型时，**THE SYSTEM SHALL** 使用服务端完整 XML 转义的 `<external_event>` / `<external_context>` 信封包装，并在 `system` 提示词中提供平实的 `<datetime>` 与 `<source_provenance>` 说明，保持 *Context, not control* 且不触碰 #4336 的权威安全门禁。
- **WHEN** PA 投递入站推送与返回任务委派工具结果时，**THE SYSTEM SHALL** 移除“其余不通知、也不回复”硬控文案、将 `push.ts` 缺省 `chat_type` 设为 `'unknown'`，并从 `delegate_task`/`append_task`/`stop_task` 返回值中剔除重复大段 `instruction`，同时完整保留 #4132 I1–I5 所需的持久归属标识。
