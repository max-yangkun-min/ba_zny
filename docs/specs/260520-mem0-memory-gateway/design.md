# 技术设计

## 架构概览

本设计把记忆能力拆成两条路径：

1. **读取与注入路径**：由确定性代码处理。用户记忆和 BizRole 记忆按当前用户消息语义召回；Skill Comments 不参与语义召回，只在加载 skill content 时附带。
2. **整理与冲突消解路径**：由后台调度器触发 `Memory Manager Agent`。assistant turn 完成后只把 Session 标记为待整理候选；只有 Session 不活跃满 10 分钟、没有运行中的 turn 或后台任务，并通过低价值会话过滤后，才启动 Memory Manager Agent。

mem0 只作为底层记忆引擎，负责抽取辅助、embedding、向量存储和候选搜索。blade-agent 自有的记忆控制层负责作用域、权限、冲突状态、注入预算、审计和 UI。

```mermaid
flowchart LR
  Turn["assistant turn 完成"] --> Candidate["标记 Session 待整理"]
  Candidate --> Scheduler["后台调度器扫描"]
  Scheduler --> Gate{"10 分钟无新用户发言\n且无运行中任务\n且通过低价值过滤"}
  Gate -->|通过| MMA["Memory Manager Agent"]
  Gate -->|不通过| Defer["跳过或推迟"]
  MMA --> Search["search_memory"]
  MMA --> Write["write_memory"]
  MMA --> Finish["finish"]
  Search --> OwnStore["blade-agent 记忆记录"]
  Search --> Mem0["mem0 + Chroma"]
  Write --> OwnStore
  Write --> Mem0

  UserMsg["用户新消息"] --> Recall["确定性召回"]
  Recall --> OwnStore
  Recall --> Mem0
  Recall --> Prompt["Prompt 注入"]

  SkillLoad["GetSkillContent / skill 准备"] --> Comments["读取 Skill Comments"]
  Comments --> Prompt
```

## 当前 BizRole 接入点

主分支已经合入 BizRole/RoleSetup：

- `SessionInfo` 已包含 `biz_role_id`，创建 Session 时 `solution_id` 和 `biz_role_id` 一起保存。
- `PromptBuilder.build_prompt()` 接收 `solution` 和 `biz_role_id`，优先使用 role 的 `compiled_template`。
- `chat.py` 会从 Session setup snapshot 还原 BizRole 编译后的 prompt。
- `sync_solution_skills()` 已按 `biz_role_id` 从 role setup 目录同步私有 skills。
- `/api/solutions/{solution_id}/biz-roles` 根据用户白名单返回可用 BizRole。

记忆系统不实现 BizRole 管理，只消费当前 Session 的 `solution_id` 和 `biz_role_id`。BizRole 记忆的 owner 建议使用稳定复合键：

```text
solution:{solution_id}/biz_role:{biz_role_id}
```

## 数据模型

第一版可以扩展现有 SQLite `memories` 表，或新增规范化表。为减少对旧 API 的破坏，建议新增字段并保持旧字段兼容。

核心字段：

| 字段 | 说明 |
|---|---|
| `record_type` | `memory` 或 `skill_comment` |
| `scope` | 长期记忆取值为 `user`、`biz_role`；Skill Comment 可为空或固定为 `skill_comment` |
| `owner` | user_id、solution/biz_role 复合键、skill_id |
| `topic` | 冲突组 key，例如 `prd_structure`、`ui_copy`、`analysis_order` |
| `content` | 最终注入的记忆文本 |
| `mem0_id` | mem0 返回的底层记录 ID；Skill Comment 不要求写入 mem0，可为空 |
| `disabled` | 是否停用 |
| `superseded_by` | 被哪条新记忆替代 |
| `source_session` | 来源 Session |
| `write_reason` | Memory Manager Agent 写入原因 |
| `created_at / updated_at / last_hit_at / hit_count` | 排序、审计和预算 |

旧字段兼容：

- 旧记录有 `skill_name` 时，视为 `record_type=skill_comment`、`owner=skill_name`。
- 旧记录没有 `skill_name` 时，视为 `scope=user`。
- 旧记录没有 `topic` 时，可以用 `legacy` 或按内容懒生成，不强制迁移。

## Memory Manager Agent

### 输入

Memory Manager Agent 不在 assistant turn 正常结束后立即触发。turn 结束只更新 Session 的待整理状态；后台调度器满足以下条件后才触发：

- Session 最近 10 分钟内没有新的用户发言。
- 当前没有运行中的 assistant turn、流式输出、等待用户确认或未完成后台任务。
- Session 通过低价值过滤，不是只有“你好”“在吗”“谢谢”等短寒暄。
- Session 自上次整理以来存在有效信息增量。

输入包括：

- Session 稳定快照，至少包含自上次整理以来的 user/assistant 消息和关键工具结果。
- 当前 `user_id`。
- 当前 `session_id`、`solution_id`、`biz_role_id`。
- 本段会话加载或运行过的 skill id。
- 会话是否异常、是否被用户中断、是否明确要求不要记忆。
- 低价值过滤判断结果。

### 触发与过滤

后台调度器建议保存以下状态：

| 字段 | 说明 |
|---|---|
| `last_user_message_at` | 最近一次用户发言时间 |
| `last_assistant_finished_at` | 最近一次 assistant turn 终态时间 |
| `pending_memory_review` | 是否存在待整理候选 |
| `last_reviewed_entry_id` | 上次整理覆盖到的对话位置 |
| `review_started_at / review_finished_at` | 整理任务审计时间 |

低价值过滤建议先用确定性规则：

- 有效用户发言轮数低于阈值时跳过。
- 有效用户文本长度低于阈值且没有关键工具调用时跳过。
- 没有出现偏好、规则、纠正、业务事实、角色流程或 skill 改进信号时跳过。
- 只有寒暄、确认、感谢或无上下文短句时跳过。
- 加载过 skill 但没有纠正或改进信号时，不写 Skill Comment。

过滤通过后才启动 Memory Manager Agent。用户在整理开始前继续发言时，调度器取消或推迟任务，并重新计算 10 分钟不活跃窗口。用户在整理已经开始后继续发言时，正在运行的整理可以完成，但下一轮召回只使用已经提交成功的记忆，不能中途修改已构造的 LLM 上下文。

### 工具空间

#### `search_memory`

用途：查询旧记忆候选，供冲突判断使用。

参数：

```json
{
  "record_type": "memory | skill_comment",
  "scope": "user | biz_role",
  "owner": "u123 | solution:product/biz_role:frontend | skill_id",
  "query": "PRD 结构偏好",
  "include_disabled": false,
  "limit": 8
}
```

约束：

- `scope=user` 只能搜索当前用户自己的记忆。
- `scope=biz_role` 必须校验当前用户可使用该 BizRole。
- `record_type=skill_comment` 只搜索当前可见 skill 的 comments。
- 返回结果包含 `memory_id`、`topic`、`content`、`disabled`、`score/similarity`、`updated_at`。

#### `write_memory`

用途：新增、替换或补充记忆。

参数：

```json
{
  "action": "add | replace | append",
  "record_type": "memory",
  "scope": "user",
  "owner": "u123",
  "topic": "prd_structure",
  "content": "用户当前 PRD 结构偏好：背景、需求列表、验收标准、风险。",
  "target_memory_id": "mem_old_1",
  "reason": "用户明确纠正旧 PRD 结构偏好"
}
```

约束：

- `replace` 的 `target_memory_id` 必须来自本轮 `search_memory` 返回结果。
- `biz_role` 写入必须存在当前 Session BizRole。
- Skill Comment 写入必须存在当前会话明确 skill 上下文，并满足纠正或改善条件。
- 工具层执行长度、数量、权限、scope/owner 校验。
- `record_type=memory` 写入 mem0 和自有记录必须保持一致；任一失败返回明确错误。
- `record_type=skill_comment` 只写 blade-agent 自有记录，不强制写入 mem0 向量库。

#### `finish`

用途：无可写内容或完成写入后结束。

参数：

```json
{
  "reason": "本轮只是普通任务数据，没有长期复用价值"
}
```

### 运行限制

- 最大工具调用次数建议为 4-6 次。
- 默认流程应尽量短：无明显记忆信号时直接 `finish`。
- 搜索不是必需步骤；只有疑似新记忆、疑似冲突或共享写入时才搜索。
- Agent 不能直接调用 mem0 SDK 或数据库，只能通过工具。

## 写入策略

### 作用域判断

| 内容类型 | 作用域 |
|---|---|
| 当前用户的个人偏好、沟通习惯、个人职责、个人历史 | `user` |
| 当前 BizRole 下所有用户都应遵守的流程、规范、判断标准 | `biz_role` |
| 对某个 skill 的使用方式、输出结构、注意事项的纠正或改进 | `skill_comment` |
| 临时事实、任务状态、单个客户当前信息、归属不确定 | `finish` 或保守写 `user` |

保守规则：

- 写 `user` 可以偏积极。
- 写 `biz_role` 必须有明显角色共享语义。
- 写 Skill Comment 必须是纠正或改善，不记录普通 skill 使用。
- 不确定时不要写共享记忆。

### 冲突消解

长期记忆冲突组由 `scope + owner + topic` 决定。Skill Comment 的冲突组由 `skill_id + topic` 决定。

| 场景 | 动作 |
|---|---|
| 没有同组 active 记录 | `add` |
| 新事实明确否定旧事实 | `replace`，旧记录 `disabled=true`，旧记录 `superseded_by=new_id` |
| 新事实是补充 | `append`，可新增补充记录或合并 canonical 内容 |
| 无法判断 | 不替换旧记录，必要时 `finish` |

mem0 OSS 当前不能可靠管理 UPDATE/DELETE 型冲突消解，因此自有记录的 `disabled/superseded_by` 是最终注入依据。

## 读取与注入

### 用户记忆

触发：每轮用户消息前。

流程：

1. 使用当前用户消息作为 query。
2. filter：`scope=user`、`owner=current_user`。
3. 通过 mem0/Chroma 搜索候选。
4. 用自有记录过滤 `disabled=false` 和 active canonical。
5. 按归一化 similarity、更新时间、hit_count 和预算裁剪。

### BizRole 记忆

触发：当前 Session 有 `solution_id` 和 `biz_role_id`。

流程：

1. 使用当前用户消息和 BizRole 上下文作为 query。
2. filter：`scope=biz_role`、`owner=solution:{solution_id}/biz_role:{biz_role_id}`。
3. 校验当前用户可使用该 BizRole。
4. 独立预算注入，不挤占用户记忆预算。

### Skill Comments

触发：`GetSkillContent` 或 skill 运行准备阶段。

流程：

1. 根据当前 skill id 读取 `record_type=skill_comment`、`owner=skill_id` 的 active comments。
2. 不使用用户当前消息做语义召回。
3. 按置顶、更新时间、重要性和预算裁剪。
4. 作为 skill content 的附加上下文返回。

## mem0 + Chroma score workaround

当前 mem0 2.x 的 Chroma adapter 会把 Chroma `distance` 当成 `score` 返回，而上层排序把 `score` 当成“越大越相关”。因此不能直接信任 mem0 返回的 score。

设计要求：

- 对 Chroma 使用原始 distance。
- 统一转成 similarity：`similarity = 1 / (1 + distance)`。
- 阈值基于 similarity，而不是 mem0 原始 score。
- 保留负例测试：用户问早餐时不应该注入 PRD 记忆。

当前已新增 `host/src/blade_agent/host/memory/relevance.py`，后续 mem0 adapter 应复用其中的归一化函数。

## Embedding 与 lexical fallback 配置

记忆后端通过 YAML 配置，不把 provider、base URL、API key 和维度继续堆到 `.env`。`.env` 只保留 `BLADE_MEMORY_CONFIG`，未设置时默认读取 `workspace/.blade/memory/config.yaml`。

YAML 第一版格式：

```yaml
version: 1
mode: auto # auto | vector | lexical

vector:
  provider: openai_compatible
  model: text-embedding-v4
  base_url: https://api.siliconflow.cn/v1
  api_key_env: SILICONFLOW_API_KEY
  dims: 1024

lexical:
  tokenizer: simple
  min_score: 0.05
```

运行策略：

- `mode=auto` 且 `vector.provider` + `vector.model` 存在时，优先初始化 mem0 + Chroma + 外部 embedding。
- `mode=auto` 且外部 embedding 未配置时，使用内置 lexical/BM25 fallback；记忆系统仍然可用。
- `mode=vector` 要求外部 embedding 配置完整且可用，否则启动失败。
- `mode=lexical` 明确使用 lexical/BM25，不初始化 mem0。
- 不再提供本地 Gemma embedding fallback；Docker 镜像不预下载 `embeddinggemma-300m`。

配置边界：

- 不新增用户可见的全局记忆禁用开关。
- 不新增全局关闭记忆的分支；Engine 启动时必须初始化某一种记忆后端，失败就启动失败。
- Chroma 固定写在 Session SQLite 所在工作区旁边，不提供独立路径配置。
- API key 不写入 YAML 明文时使用 `api_key_env` 指向现有 secret 环境变量。

## API 与 UI

### 后端 API

保留 `/api/memories` 现有语义，并扩展：

- `scope`
- `record_type`
- `owner`
- `topic`
- `status`
- `biz_role_id`
- `skill_id`

管理操作：

- 新增
- 编辑
- 停用/启用
- 删除
- 筛选
- 查看同步状态和写入原因

### 前端 UI

保留 `/memories` 路由，主入口迁移到用户菜单下的记忆弹窗。

弹窗分组：

- 用户记忆
- BizRole 记忆
- Skill Comments

非技术用户文案应避免 mem0、embedding、vector store 等术语，使用“我的记忆”“角色记忆”“技能备注”等业务语言。

## 失败策略

- mem0、Chroma、embedding 初始化失败时服务启动失败。
- 记忆基础设施没有用户可见的全局 disable 开关。
- 记忆基础设施没有可跳过初始化的强校验开关。
- 用户级和 Session 级开关只控制该用户/Session 是否使用记忆，不关闭基础设施。
- 用户记忆或 BizRole 记忆出现 mem0 写入成功但自有记录失败，或自有记录成功但 mem0 失败时，都必须返回明确错误并尽量回滚。
- Skill Comment 不强制同步 mem0，失败边界以自有记录写入结果为准。

## 测试策略

后端测试：

- Memory Manager Agent 触发门槛：10 分钟不活跃、活跃 Session 不整理、新用户消息推迟整理、后台任务未完成不整理、低价值会话跳过。
- Memory Manager Agent 工具空间：搜索、写入、结束、工具调用上限。
- `replace` 只能引用搜索候选 ID。
- 没有 BizRole 时不能写 `biz_role`。
- 没有 skill 上下文时不能写 Skill Comment。
- Chroma distance 归一化和负例“不相关不注入”。
- 用户记忆、BizRole 记忆、Skill Comments 的读取路径隔离。
- Session 记忆关闭时不召回、不写入、不附带 Skill Comments。

前端测试：

- 记忆弹窗三类分组和筛选。
- `/memories` 路由兼容。
- 编辑、停用、删除后的刷新和错误提示。

人工冒烟：

- 用户纠正 PRD 偏好后，旧偏好不再注入。
- 用户问无关早餐问题时，不注入 PRD 记忆。
- 加载竞品分析 skill 时附带 Skill Comments；普通聊天不出现该 Skill Comments。
- Session 选择 BizRole 后能注入对应角色记忆。
