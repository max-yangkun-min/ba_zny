# LLM Payload 业务日志 + 划词标注 + 导出

## 简介

为开发者提供「真实发往 LLM API 的 payload」的可视化、标注与导出能力，用于 debug 与 skill 迭代。

现状：会话 JSONL 仅记录"逻辑历史"（人类视角的对话），不包含 system prompt 拼接结果、动态注入的 skill 描述、tool schema、compaction/裁剪后的真实上下文。当 skill 表现不符合预期时，开发者无法看到模型当时究竟"看到了什么"。

本功能：
1. 后端拦截每次 LLM API 调用，**异步保序**落盘 payload 到 sqlite
2. 前端新增独立 tab，按 session 展示所有 payload，渲染为人类友好的 markdown
3. 支持划词标注（任意文本片段 + 自由文字评论）
4. 按 session 导出为 markdown（标注以引用块嵌入对应位置）
5. 定时清理：未置顶且超过 5 天不活跃的会话，其 payload 自动清理（标注一并清理）

## 关键决策

| ID | 决策 | 备选 / 拒绝原因 |
|---|---|---|
| D-01 | 数据源：后端拦截真实 API payload | 备选「从 JSONL 重建」，被拒因为 system prompt / tools schema / compaction 后真实上下文 都缺失 |
| D-02 | 存储后端：sqlite 新表 `llm_payloads` + `payload_annotations`，与 `SessionIndex` 同库 | 备选「JSONL 追加」，被拒因为单条 payload 可达数十 KB，且需要随会话级联清理 |
| D-03 | 写入策略：异步 fire-and-forget，**每 session 一个 asyncio.Queue + 单 worker 串行消费**，跨 session 并发，session 内 FIFO | 备选「全局单 worker」太慢；备选「直接写 + 加 seq_no 排序」复杂度高、读侧每次都要 ORDER BY |
| D-04 | 拦截点：`OpenAICompatLLMClient.complete()` 内，在 `_build_request_kwargs` 之后、stream 启动之前；记录最终 `kwargs`（含 messages / tools / model / temperature 等），以及调用结束后的响应摘要 | 拦截 `agent_loop()` 看不到真实 prepared_messages |
| D-05 | session_id 传递：扩展 `LLMRequestConfig` 增加 `session_id` 与 `turn_id` 可选字段，由 ChatOrchestrator 注入；LLMClient 不强依赖（None 时不落盘） | 全局 ContextVar 隐式传递更隐蔽，不利于测试 |
| D-06 | 清理任务：server 启动时拉起 `asyncio.Task`，每 1 小时跑一次，删除 `pinned=false AND last_active < now-5d` 的 session 对应所有 payload + annotations | cron 外部依赖太重 |
| D-07 | 标注锚点：基于「payload_id + 文本片段哈希 + 字符偏移」组合定位。导出时优先按 offset 精确匹配，失败回退到片段匹配，再失败丢弃并提示 | DOM Range 序列化只能在浏览器内还原，无法服务端使用 |
| D-08 | 标注存储：`payload_annotations(id, payload_id, session_id, anchor_text, anchor_offset, anchor_length, comment, created_at, updated_at)`；`payload_id` 外键级联删除 | — |
| D-09 | 渲染样式：每个 payload 折叠展示，顶部为元数据（model / 调用序号 / 时间 / tool 数量），展开后按 role 分块（system / user / assistant / tool），代码块语法高亮；tools schema 折叠在尾部 | — |
| D-10 | 导出格式：单一 markdown 文件，按时间序列出所有 payload；标注以 `> 📝 [标注] {comment}` 引用块跟在被标注片段下方 | json/txt 暂不做，按需迭代 |
| D-11 | 导出范围：整个 session 全部 payload + 全部标注 | 「仅标注过滤」暂不做 |
| D-12 | 入口位置：会话详情页右侧新增独立 tab「调试日志」，仅开发者可见的功能（暂不做权限控制，先全员可见，后续按需加 feature flag） | 不替换现有 ChatView |
| D-13 | 大 payload 处理：单条 payload `>200KB` 时，messages 数组中超过 32KB 的单条 message 内容只截断展示（前后各 4KB + 省略号），原始完整内容仍存 sqlite | UI 渲染卡顿 |

## 需求

### 需求 1 - 拦截并异步保序落盘 LLM payload

**用户故事：** 作为开发者，我希望系统自动记录每次发往 LLM 的真实 payload，以便事后排查 skill 行为异常。

#### 验收标准

1. 当 ChatOrchestrator 触发一次 LLM 调用时，系统应该在 API 请求发起前捕获完整的 `kwargs`（messages / tools / model / temperature / 等）
2. 落盘操作必须异步执行，不阻塞 LLM 主调用链路（落盘失败不影响对话）
3. 同一个 session 内多次 LLM 调用的落盘顺序必须严格等于发起顺序
4. 不同 session 之间允许并发落盘
5. 当 LLMClient 收不到 session_id 时（如 tui 直接调用），不落盘也不报错
6. 落盘记录包含：唯一 id、session_id、turn_id（可选）、调用序号（session 内自增）、发起时间、请求体 JSON、响应摘要（finish_reason / usage / 字符数）

### 需求 2 - 前端业务日志 tab 与友好渲染

**用户故事：** 作为开发者，我希望在会话页面打开一个 tab，看到所有 LLM 调用的真实 payload 被结构化展示。

#### 验收标准

1. 会话详情页应该提供一个独立 tab，命名「调试日志」
2. tab 内按调用序号列出该 session 的所有 payload，每条默认折叠，展开后渲染：
   - 元信息（model / 序号 / 时间 / messages 数量 / tools 数量 / finish_reason）
   - messages 按 role 分块展示（system / user / assistant / tool），role 与 name 用 badge 标识
   - 文本内容以 markdown 渲染，代码块语法高亮
   - tool_calls 中的 JSON 参数格式化展示
   - tools schema 在尾部独立折叠区
3. 单条 message 内容超过 32KB 时，UI 截断展示前后各 4KB + 中间省略号 + 「查看完整」按钮（点击拉取完整内容）
4. tab 切换不打断现有聊天界面，不影响 socket 流

### 需求 3 - 划词标注

**用户故事：** 作为开发者，我希望在 payload 中选中任意文字写下评论，以便记录我对这段上下文的观察。

#### 验收标准

1. 用户在 payload 渲染区域内用鼠标选中任意文字时，应该出现「+ 标注」浮窗按钮
2. 点击按钮弹出输入框，用户输入评论文字后保存
3. 已标注的文字片段以高亮背景显示，hover 显示评论内容
4. 用户可以编辑或删除自己创建的标注
5. 标注立即调用后端 API 持久化（乐观更新 UI）
6. 同一段文字可以有多个标注

### 需求 4 - 按 session 导出 markdown

**用户故事：** 作为开发者，我希望把整个 session 的 payload + 标注 一键导出为 markdown，喂给 Claude Code 帮我改进 skill。

#### 验收标准

1. 调试日志 tab 顶部应该有「导出 Markdown」按钮
2. 点击后下载一个 markdown 文件，文件名格式 `session-{id}-payloads-{date}.md`
3. markdown 结构：
   - 顶部：session 元信息（id / 创建时间 / 标题 / 总 payload 数 / 总标注数）
   - 按时间顺序列出每个 payload，每个 payload 一个二级标题
   - payload 内按 role 分块（三级标题），内容原样保留
   - 每条标注以 `> 📝 **[标注 #N]**: {comment}` 引用块跟在被标注片段所在 message 块的末尾
4. 当某条标注的文本锚点定位失败时，标注集中追加到该 payload 末尾的「⚠️ 无法精确定位的标注」段落

### 需求 5 - 定时清理

**用户故事：** 作为运维，我希望系统自动清理过期会话的 payload，避免存储无限增长。

#### 验收标准

1. server 启动时应该拉起一个后台清理任务
2. 任务每 1 小时执行一次
3. 清理目标：`pinned = false AND last_active_at < now - 5 days` 的所有 session
4. 清理范围：对应 session 的所有 `llm_payloads` 行 + 级联的 `payload_annotations` 行
5. 清理操作不影响会话本身（JSONL 历史、SessionIndex 元数据保留）
6. 清理失败应该写日志，不能中断 server
