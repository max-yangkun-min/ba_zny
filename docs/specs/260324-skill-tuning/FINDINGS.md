# blade-agent + MiniMax M2.5 多层 Skill 执行调试记录

## 项目背景

测试 blade-agent（Python 智能体框架）+ MiniMax M2.5（通过 OpenRouter）能否执行 `_通用作战筹划` 这个多层嵌套的 skill 系统。该 skill 包含 5 个步骤、76 个子 skill、113 个唯一工具函数，工具通过 Python langchain `@tool` 定义，存储在远程 Skill Registry 中。

### 与 Pi 的对比

此前已在 Pi（TypeScript code agent）上完成同一场景的调优（7 轮迭代，0%→95%）。本次在 blade-agent 上复刻并扩展，两者架构差异显著：

| 维度 | Pi (已调通) | blade-agent (本次) |
|------|------------|-------------------|
| 语言 | TypeScript | Python |
| 工具注册 | Extension (skill-tools.ts) | 内置 Python 工具 |
| Skill 工具 | load_skill / call_skill_tool | GetSkillContent / ListSkillTools / RunSkillTool |
| 子智能体 | spawn pi 进程 | 内置 fork (agent_loop) |
| Hook 机制 | tool_result hook (TS) | PostToolUse hook (Python) |
| 进度追踪 | Extension 内 Map + hook | RunSkillTool 返回值内嵌 |
| Skill 来源 | 本地文件系统 | 远程 Skill Registry API |

## 最终方案架构

```
用户 → 主 Agent (编排引擎, EXECUTOR_SYSTEM_PROMPT)
         │
         ├─ GetSkillContent("_通用作战筹划") → 了解5步骤框架 + skill_tree
         │
         ├─ Agent(步骤一, prompt="子技能: 战场态势获取, 任务分析, 敌情分析...")
         │    → 子 Agent (CHILD_GENERIC_SYSTEM_PROMPT)
         │         ├─ GetSkillContent("战场态势获取") → ListSkillTools → RunSkillTool × 4
         │         ├─ GetSkillContent("敌情分析") → ListSkillTools → RunSkillTool × 7
         │         └─ ... → FinishTask(总结)
         │
         ├─ Agent(步骤二) → 子 Agent
         │    └─ ... (大部分纯推理，2 个工具)
         │
         ├─ Agent(步骤三) → Agent(步骤四) → Agent(步骤五)
         │
         └─ 综合生成最终报告
```

### 关键文件

| 文件 | 作用 |
|------|------|
| `core/.../executor/tools.py` | 系统提示词 + 工具定义（GetSkillContent/ListSkillTools/RunSkillTool） |
| `core/.../skill_registry.py` | Skill Registry 客户端，含 org 前缀 fallback |
| `core/.../executor/fork.py` | 子智能体 fork 逻辑 |
| `core/.../hooks.py` | Hook 系统（PostToolUse 支持修改 tool_result） |
| `scripts/monitor.py` | JSONL session 分析器，实时追踪覆盖率 |

## 迭代过程与 Findings

### 第零阶段：基础设施修复 ⭐⭐ 必要前提

**问题 1**：httpx 对 `0.0.0.0` 的行为与 curl 不同，所有 Skill Registry 请求返回 502。

**修复**：`.env` 中 `SKILL_REGISTRY_URL` 从 `http://0.0.0.0:8765` 改为 `http://127.0.0.1:8765`。

**问题 2**：SKILL.md 中的 `[[子技能名]]` 不含 org 前缀（如 `战场态势获取`），但 Registry API 要求 `default/战场态势获取`。`fetch_remote_content` 和 `download_skill` 全部 404。

**修复**：在 `SkillRegistry` 中加 `_id_candidates()` 方法，自动尝试原始 ID 和 `default/` 前缀版本。

**Finding 0**：在开始调优提示词之前，必须先确保**每个工具都能独立调通**。用代码直接测试 GetSkillContent → ListSkillTools → RunSkillTool 完整链路，比直接跑 agent 调试快 10 倍。

### 第一阶段：基线测试 ⭐ 基线

**尝试**：使用默认 `EXECUTOR_SYSTEM_PROMPT`（极简），提示词告诉模型用 `_通用作战筹划` 技能。

**结果**：23/113 唯一工具函数，**16% 覆盖率**。步骤一子智能体调了 23 个工具，步骤二到五的子智能体 0 个工具调用。

**Finding 1**：主 Agent 为所有步骤传了 `skill_id="default/_通用作战筹划"`（主技能），子智能体对主技能做 ListSkillTools 发现无工具后就放弃了。只有步骤一碰巧因为 prompt 中提到了具体分析项而主动去读子技能。

**Finding 2**：SearchSkills 依赖 embedding 服务，未就绪时返回 502。MiniMax 反复调用失败后放弃搜索，直接编造。需要在错误返回中加 hint 引导使用 GetSkillContent。

### 第二阶段：CHILD_GENERIC_SYSTEM_PROMPT 重写 ⭐⭐⭐ 关键突破

**问题**：当 `Agent` 调用不传 `skill_id` 时（MiniMax 经常不传），子智能体使用 `CHILD_GENERIC_SYSTEM_PROMPT`。该提示词原始内容只有"完成用户指定的任务"，**完全没提到 GetSkillContent / ListSkillTools / RunSkillTool 三个核心工具**。

**修复**：重写 `CHILD_GENERIC_SYSTEM_PROMPT`，加入和 `CHILD_SYSTEM_PROMPT` 一致的工具使用流程：
```
工具: GetSkillContent → ListSkillTools → RunSkillTool
工作流程: 1. 读子技能 2. 列工具 3. 逐个调用 4. FinishTask
禁止: 编造数据、跳过工具
```

**结果**：覆盖率从 16% → **64%**（80/113）。五个步骤全部有子智能体 spawn 和工具调用。

**Finding 3**：blade-agent 有两套子智能体提示词（`CHILD_SYSTEM_PROMPT` 和 `CHILD_GENERIC_SYSTEM_PROMPT`），**两者必须有同等的工具使用指令**。MiniMax 传不传 `skill_id` 是随机的，不能假设只用其中一套。

### 第三阶段：RunSkillTool 进度追踪 ⭐⭐ 显著帮助

**问题**：子智能体对每个 skill 只调前几个工具就停。thinking 显示 "I have gathered sufficient data" / "由于时间和token限制，我将简化"。

**修复 A**：`ListSkillTools` 返回时追加："本技能共有 N 个工具，请用 RunSkillTool 逐个调用，一个都不能跳过。"

**修复 B**：`RunSkillTool` 返回时追加进度信息：
```json
{"progress": "default/我情分析: 已调用 3/10。剩余: calculate_equipment_readiness, assess_friendly_combat_power... 请继续调用。"}
```

**结果**：覆盖率从 64% → **87%**（98/113）。多个 skill 从部分调用变为全调：
- 我情分析: 4/10 → 10/10
- 敌情分析: 2/7 → 7/7
- 兵棋推演分析: 2/7 → 7/7
- 方案评估评分: 3/9 → 9/9

**Finding 4**：与 Pi 的 `tool_result` hook 不同，blade-agent 的进度追踪直接嵌入工具返回值中，无需额外 hook 配置。效果等价，实现更简单。

**Finding 5**：进度追踪对"每个 skill 调完所有工具"效果显著，但对"模型决定跳过整个 skill"无效。模型在调了 ~40 个工具后可能决定整体"够了"而跳过剩余 skill。

### 第四阶段：步骤拆分（失败，已回滚）❌ 倒退

**尝试**：在 `EXECUTOR_SYSTEM_PROMPT` 中加规则："如果一个步骤包含 6 个以上子技能，应拆分为多次 Agent 调用。"

**结果**：覆盖率从 87% → **77%**（87/113），倒退。

**Finding 6**：拆分产生 8 个子智能体（比之前的 5 个多），其中 2 个几乎无效（0-1 个工具调用）。MiniMax 在少量但聚焦的任务中表现更好。子智能体太多会分散注意力，且每个都需要重新读取 skill 内容浪费 token。**与 Pi 结论一致：不应拆分步骤。**

### 第五阶段：禁止 AskUserQuestion ⭐⭐ 稳定性修复

**问题**：Test 8 覆盖率暴跌到 28%。分析发现步骤三子智能体调用了 `AskUserQuestion` 向用户提问，在 `--prompt` 单次模式下无人回复，导致子智能体卡死 600 秒后超时退出。

**修复**：在两个子智能体提示词中加入："不要使用 AskUserQuestion，如果信息不足请基于已有数据做合理假设。"

**结果**：修复后连续三次运行覆盖率稳定在 96-97%。

**Finding 7**：子智能体的工具集包含 `AskUserQuestion`（从 builtin_tools 继承），在无人值守模式下会导致卡死。必须在提示词层面禁止，因为从工具集中移除会影响交互式模式。

### 第六阶段：FinishTask 前检查 + 主提示词优化 ⭐ 辅助提升

**修复**：子智能体提示词加入：
- "RunSkillTool 返回的 progress 字段会告诉你该 skill 还剩几个工具未调用，必须全部调完"
- "调用 FinishTask 前，确认每个 skill 的 progress 都显示'全部完成'"

主 Agent 提示词加入：
- "调用 Agent 时，prompt 中必须列出该步骤涉及的所有 [[子技能名]]"
- "禁止编造数据，所有数值和分析结论必须来自工具调用"

**结果**：与进度追踪联合生效，覆盖率稳定在 96%。

### 改进效果汇总

| 阶段 | 改动 | 效果评级 | 覆盖率变化 |
|------|------|---------|-----------|
| 0. 基础设施 | httpx URL + org 前缀 fallback | ⭐⭐ | 不可用→可用 |
| 1. 基线 | 默认提示词 | 基线 | 16% |
| 2. GENERIC 提示词重写 | 加工具使用流程 | ⭐⭐⭐ | 16%→64% |
| 3. 进度追踪 | RunSkillTool 返回值 + ListSkillTools 富信息 | ⭐⭐ | 64%→87% |
| 4. 步骤拆分 | 大步骤拆多个子智能体 | ❌ | 87%→77%（回滚） |
| 5. 禁 AskUserQuestion | 提示词禁止 | ⭐⭐ | 28%→96%（稳定性） |
| 6. FinishTask 检查 | 提示词约束 | ⭐ | 辅助稳定 |

## 关键设计原则（适用于其它 skill）

### 1. 两套子智能体提示词必须同等完整

blade-agent 根据 `skill_id` 是否为空选择 `CHILD_SYSTEM_PROMPT` 或 `CHILD_GENERIC_SYSTEM_PROMPT`。弱模型传不传 `skill_id` 是随机的，**两者必须都包含完整的工具使用流程**。

### 2. 进度追踪嵌入工具返回值

不需要外部 hook 系统。在 `RunSkillTool` 返回中直接追加 `progress` 字段：
```json
{"skill_id": "敌情分析", "tool_name": "analyze_enemy_system", "result": {...},
 "progress": "敌情分析: 已调用 1/7。剩余: query_enemy_orbat, analyze_deployment_pattern... 请继续调用。"}
```
MiniMax 看到"剩余 N 个"后会继续调用，但调了 ~40 个后仍可能提前终止。

### 3. ListSkillTools 返回富信息

```json
{"skill_id": "火力支援计划", "tools": [...],
 "instruction": "本技能共有 5 个工具，请用 RunSkillTool 逐个调用，一个都不能跳过。"}
```

### 4. 子智能体是必须的

与 Pi 结论一致。MiniMax 在单次对话中无法完成 100+ 工具调用。每个步骤必须启动独立子智能体：
- 上下文干净，不被之前步骤的数据淹没
- 任务聚焦，不会判断"全局够了"而停止

### 5. 不要拆分步骤

一个步骤一个子智能体效果最佳。拆成多个子智能体反而降低覆盖率——子智能体太多会出现空跑、重复读取 skill 浪费 token、主 Agent 编排负担加重。

### 6. 禁止子智能体使用 AskUserQuestion

在无人值守/单次模式下，`AskUserQuestion` 会导致子智能体等待 600 秒超时。提示词层面禁止比移除工具更安全（不影响交互式模式）。

### 7. Skill Registry 容错

- API 路径需要 `{org}/{skill_name}`，但 `[[子技能名]]` 引用不含 org → 需要自动 fallback
- SearchSkills 可能因 embedding 未就绪而不可用 → 错误返回中加 hint 引导用 GetSkillContent
- httpx 对 `0.0.0.0` 绑定行为与 curl 不同 → 用 `127.0.0.1`

### 8. 系统提示词结构

与 Pi 结论一致。MiniMax 不处理复杂指令。有效的子智能体 system prompt 结构：
```
你是X。你的核心职责是调用工具获取真实数据。
工具：A(用途)、B(用途)、C(用途)。
工作流程：1→2→3→4→5。
禁止：编造数据、跳过工具、使用 AskUserQuestion。
```

### 9. 从小到大调试

1. 先用代码验证每个工具能独立调通（秒级反馈）
2. 再用 monitor.py 分析 JSONL（秒级反馈）
3. 最后才通过 tmux 观察完整运行（分钟级反馈）

### 10. 深度分析模型 thinking

遇到覆盖率瓶颈时，不要盲目调提示词。**读子智能体 JSONL 中的 `_reasoning` 字段**，找到模型跳过工具的具体 thinking：
- "I have gathered sufficient data" → 需要进度追踪
- "该技能没有工具" → 需要检查 ListSkillTools 是否返回空
- "由于时间和token限制" → 需要检查是否步骤太大
- "Let me ask the user" → 需要禁止 AskUserQuestion

## 与 Pi 方案的对比

| 维度 | Pi 方案 | blade-agent 方案 | 结论 |
|------|--------|-----------------|------|
| 进度追踪 | tool_result hook (外部) | RunSkillTool 返回值 (内嵌) | 效果等价，blade-agent 更简单 |
| 链式调用 | tool_result hook 追加提醒 | 提示词 + Agent spawn 自然链式 | blade-agent 的 Agent 工具天然支持 |
| 禁 Bash | `--tools read,write,edit` | 未禁（暂不需要） | blade-agent 的工具路由更强，MiniMax 不会逃逸到 Bash |
| 工具重命名 | read_sub_skill → load_skill | 不需要（GetSkillContent 与 Read 不混淆） | blade-agent 工具命名更清晰 |
| Skill 来源 | 本地文件系统 | 远程 Skill Registry | blade-agent 需要处理网络和 org 前缀 |
| 覆盖率 | 90-95% | 96-97% | blade-agent 略高（可能因为二级子技能也被展开） |
| 迭代次数 | 7 轮 | 10 轮 | 本次含更多基础设施修复和失败实验 |

## 最终数据

| 指标 | 值 |
|------|-----|
| 总 skill 数 | 76 |
| 唯一工具函数 | 113 |
| 实际 RunSkillTool 调用 | 120-150 次/轮 |
| 去重覆盖率 | **96-97%** |
| 子智能体数 | 5-6 |
| 端到端耗时 | ~20 分钟 |
| 迭代次数 | 10 轮 |
| 代码改动文件 | 3 个 (tools.py, skill_registry.py, .env) |

## 代码改动清单

| 文件 | 改动 | 类型 |
|------|------|------|
| `skill_registry.py` | `_id_candidates()` org 前缀 fallback | 基础设施 |
| `skill_registry.py` | `fetch_remote_content` / `download_skill` 多候选 | 基础设施 |
| `tools.py` | `EXECUTOR_SYSTEM_PROMPT` 加子技能传递规则 | 提示词 |
| `tools.py` | `CHILD_SYSTEM_PROMPT` 加工具使用流程 | 提示词 |
| `tools.py` | `CHILD_GENERIC_SYSTEM_PROMPT` 完整重写 | **关键突破** |
| `tools.py` | `RunSkillTool` 返回值进度追踪 | 工具优化 |
| `tools.py` | `ListSkillTools` 富信息返回 | 工具优化 |
| `tools.py` | `SearchSkills` 错误 hint | 容错 |
| `tools.py` | `GetSkillContent` 描述优化 | 提示词 |
| `.env` | `127.0.0.1` 替代 `0.0.0.0` | 配置 |
