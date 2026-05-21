# 设计审查

## 结论

当前 `requirements.md`、`design.md` 和 `memory-flow.html` 已经对齐到同一套方案：

- 写入与冲突消解由后台触发的受限工具空间 `Memory Manager Agent` 处理。
- 读取与注入由确定性代码处理。
- 用户记忆和 BizRole 记忆按当前用户消息召回。
- Skill Comments 不参与语义召回，只随 skill content 加载附带。
- assistant turn 完成后只标记 Session 待整理；Session 10 分钟不活跃、无运行中任务且通过低价值过滤后才启动整理。
- mem0 只作为底层记忆引擎，不直接暴露给业务代码。
- mem0 + Chroma 的 score bug 通过自有归一化逻辑兜底。

## 已修正问题

### 1. “Gateway” 命名容易误导

问题：requirements 中仍使用 `Memory Gateway`，但近期讨论已经明确这个组件不是基础设施网关，而是产品语义控制层。

处理：已改为“记忆控制层”，并注明代码命名可采用 `MemoryService` 或相近名称。

### 2. 固定 Workflow 与 Agent 边界混淆

问题：早期图示把写入判断描述成固定一次 LLM 调用的 Workflow，不足以处理搜索旧记忆、冲突消解、补充或跳过等自主决策。

处理：已改为 `Memory Manager Agent`，并明确其工具空间为 `search_memory`、`write_memory`、`finish`。

### 3. Skill 评论读取路径过重

问题：早期方案把 skill 相关内容也纳入用户消息语义召回，会增加串用和误召回风险。

处理：已改为 Skill Comments，只在 `GetSkillContent` 或 skill 运行准备阶段随 skill content 附带。

### 4. 每轮后立即整理成本过高

问题：早期方案在 assistant turn 完成后立即运行 Memory Manager Agent，会导致短寒暄、连续多轮对话和活跃任务都触发整理。

处理：已改为会话级延迟整理。turn 完成后只标记待整理候选；后台调度器等待 10 分钟无新用户发言、无运行中任务，并通过低价值过滤后才启动 Memory Manager Agent。

### 5. Chroma score 语义风险

问题：mem0 2.x + Chroma 会把 Chroma distance 当作 score 使用，导致无关结果可能显示 `score=1.0`。

处理：设计要求使用 `normalize_vector_score(kind="l2_distance")` 归一化；已新增单元测试覆盖。

## 剩余设计风险

### 1. Memory Manager Agent 成本与延迟

风险：Memory Manager Agent 可能增加成本。

缓解：采用 10 分钟不活跃阈值、低价值会话过滤和最大工具调用次数；活跃 Session 不启动整理。

### 2. BizRole 共享记忆污染

风险：模型可能把个人偏好误写成 BizRole 共享记忆。

缓解：工具层要求当前 Session 存在可用 BizRole；`biz_role` 写入必须有明确 `reason`；不确定时默认写 user 或 finish。

### 3. Skill Comments 写入过多

风险：普通 skill 使用被错误保存为 Skill Comment。

缓解：工具层只允许在当前轮存在明确 skill 上下文时写入；prompt 要强调普通使用不写，只有纠正或改进才写。

## 审查结论

无阻塞问题。需求、设计、任务拆分和当前实现已经对齐。

## 效果测试结论

使用同一组小样本对比 `mem0 only` 与 `mem0 + Memory Manager + MemoryService`：

- `mem0 only` 会把 user、BizRole、Skill Comment 混在同一个用户维度里召回，且旧 PRD 偏好和新纠正会同时出现。
- `mem0 + MemoryService` 关闭 mem0 二次抽取，仅把 Memory Manager 产出的 canonical 内容写入向量库；召回后必须回到 SQLite 行做 `scope/owner/mem0_id` 强过滤。
- `Memory Manager` 在修正提示词后能把“纠正一下，PRD 应该先写业务背景”识别为 user memory 替换，而不是误写入 BizRole。
- 最终结果中，旧 user PRD 记忆被 `superseded_by` 失效；BizRole 只召回前端角色规则；Skill Comment 不参与普通语义召回。

测试命令：

```bash
uv run python docs/specs/260520-mem0-memory-gateway/memory_effect_eval.py \
  --embedding-model .blade/memory/models/google/embeddinggemma-300m
```
