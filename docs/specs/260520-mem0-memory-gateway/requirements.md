# 需求文档

## 简介

当前记忆功能已经具备 SQLite 存储、对话后提取、对话前注入和“我的记忆”管理页，但它仍然偏向单用户工作经验缓存，无法支撑 SaaS 形态下的两类长期记忆与技能评论治理：用户自己的记忆、业务角色共享记忆，以及附着在 skill 内容上的 Skill Comments。

本功能目标是引入基于 mem0 SDK 的记忆引擎，同时保留 blade-agent 自己的记忆控制层（代码命名可采用 `MemoryService` 或相近名称）。mem0 负责底层抽取辅助、向量化和语义候选检索；blade-agent 负责业务作用域、权限边界、管理 UI、审计字段、冲突状态、注入预算和现有事件一致性。第一版使用 Chroma 作为本地轻量向量存储，适合快速验证和后续替换为生产向量库。

主分支已经合入 Solution 的 BizRole/RoleSetup 能力：用户从 Solution 创建 Session 时选择业务角色，系统把 RoleSetup 解析成 SessionSetup 并保存到 Session snapshot。记忆系统不重复实现角色管理，而是直接消费 Session 上的 `solution_id`、`biz_role_id` 和当前用户可用角色信息。

## 关键决策

- **D-01：mem0 只作为底层记忆引擎。** 前端、API 和 Agent 运行时不直接暴露 mem0；所有读写都经过 blade-agent 的记忆控制层。
- **D-02：第一版使用 mem0 Python SDK。** 不引入 mem0 self-hosted server，避免额外服务部署和认证面。
- **D-03：第一版使用 Chroma 作为 mem0 向量存储。** Chroma 用于本地 PoC 和轻量部署，后续可在记忆控制层后替换为 Qdrant、PGVector 或其他存储。
- **D-04：LLM 配置复用主模型。** mem0 的记忆抽取与合并默认复用 `API_KEY`、`BASE_URL`、`MODEL_ID`；第一版不新增重复的记忆 LLM 配置。
- **D-05：embedding 通过版本化 YAML 配置。** `.env` 只保留 `BLADE_MEMORY_CONFIG` 入口；YAML 必须包含 `version: 1`，用于后续向前兼容。
- **D-06：记忆基础设施必须始终初始化。** 产品不提供全局关闭或“是否强校验”的开关；记忆系统必须可用。配置外部 embedding 时优先使用 mem0 + Chroma；未配置外部 embedding 时使用内置 lexical/BM25 fallback，而不是本地 Gemma fallback。
- **D-07：不迁移历史 SQLite 记忆。** 第一版只对新写入的记忆同步 mem0；旧 SQLite 记忆继续可展示和可用，但不强制补写到 mem0。
- **D-08：保留并扩展现有管理能力。** `/memories` 路由继续存在，主要交互迁移到用户菜单下的记忆弹窗；用户可以查看、编辑、停用和删除用户记忆、业务角色记忆与 Skill Comments。
- **D-09：用户记忆、业务角色记忆和 Skill Comments 均允许用户直接编辑并立即生效。** 第一版不引入 pending review 或审批流；Skill Comment 被修改后会影响后续加载该 skill 内容的用户。
- **D-10：用户记忆和业务角色记忆采用激进写入，Skill Comments 采用谨慎写入。** 用户记忆和业务角色记忆可以从对话中主动提取；Skill Comments 默认不自动写入，只有用户纠正 skill 使用方式、提出可复用改进，或执行中验证出稳定改进经验时才写入。
- **D-11：业务角色记忆依赖 BizRole/RoleSetup。** 记忆系统只消费当前 Session 的业务角色标识，不自行实现 admin、白名单或角色选择逻辑。
- **D-12：Skill Comments 不参与用户消息语义召回。** 用户记忆和业务角色记忆按当前用户消息召回；Skill Comments 是 skill 内容下的评论，只在 `GetSkillContent` 或 skill 运行准备阶段随 skill content 附带，并使用独立预算。
- **D-13：写入和冲突消解由 Memory Manager Agent 处理。** 记忆写入不是固定一次 LLM 调用的 workflow；系统应该提供受限工具空间，让 Memory Manager Agent 自主决定是否搜索旧记忆、写入、替换、补充或结束。读取和注入仍然走确定性路径。

## 需求

### 需求 1 - 记忆控制层与 mem0 后端

**用户故事：** 作为开发者，我希望在现有记忆系统前增加一个记忆控制层，以便在不暴露 mem0 实现细节的情况下使用 mem0 的抽取辅助、向量化和检索能力。

#### 验收标准

1. 系统启动时应该通过 mem0 Python SDK 初始化记忆引擎。
2. 系统不应该提供全局禁用记忆基础设施的产品开关。
3. 当 mem0、Chroma 或 embedding 初始化失败时，系统应该直接启动失败，并输出可操作的错误信息。
4. 当调用记忆读写能力时，业务代码应该依赖 blade-agent 的记忆控制层接口，而不是直接调用 mem0 SDK。
5. 当 mem0 返回内部 ID 时，系统应该把该 ID 记录在 blade-agent 自有记忆记录中，便于后续同步更新和删除。

### 需求 2 - 记忆与 Skill Comment 归属

**用户故事：** 作为用户，我希望系统区分我的个人记忆、当前业务角色共享记忆和 skill 内容评论，以便 Agent 在不同工作场景中使用合适的上下文。

#### 验收标准

1. 当保存长期记忆时，系统应该为每条记忆标注 `scope`，取值至少包含 `user` 和 `biz_role`。
2. 当 `scope=user` 时，记忆应该只属于当前用户。
3. 当 `scope=biz_role` 时，记忆应该属于当前 Solution 下的当前 BizRole；在 BizRole 信息不可用时，不应该自动写入业务角色记忆。
4. 当保存 Skill Comment 时，系统应该使用独立的记录类型或等价字段标识它是 `skill_comment`，并绑定到明确的 skill 标识。
5. 当当前轮无法确定 skill 时，系统不应该自动写入 Skill Comment。
6. 当同一轮对话同时具备用户、业务角色和 skill 上下文时，系统可以为用户和业务角色生成候选记忆；Skill Comment 只有在满足谨慎写入条件时才生成。
7. 当旧记忆缺少 `scope` 时，系统应该按 `skill_name` 是否存在兼容映射：有 `skill_name` 的旧记录视为 Skill Comment，否则视为 `user` 记忆。

### 需求 3 - 分层写入与 Skill Comment 写入

**用户故事：** 作为用户，我希望 Agent 能主动沉淀个人偏好和业务角色经验，同时避免普通 skill 使用污染 skill 内容评论。

#### 验收标准

1. 当用户发送新消息时，系统应该先执行记忆召回和上下文注入，不应该在此时启动 Memory Manager Agent 做写入整理。
2. 当一次 assistant turn 进入终态后，系统应该只把该 Session 标记为“待整理候选”，不应该立即启动 Memory Manager Agent；终态包括正常回答完成、明确拒绝完成、用户停止后仍有稳定阶段性结论，或系统判定可安全整理的失败状态。
3. 当 Session 仍然活跃、assistant turn 仍在工具执行、流式输出、等待用户确认或存在未完成后台任务时，系统不应该启动该 Session 的 Memory Manager Agent。
4. 当 Session 在最近 10 分钟内没有新的用户发言，且当前没有运行中的 assistant turn 或后台任务时，系统才可以把该 Session 视为不活跃并进入整理资格检查。
5. 系统应该通过后台调度器定期扫描待整理 Session；扫描间隔可以小于 10 分钟，但实际整理必须满足不活跃时间阈值。
6. 当用户在整理开始前发送新消息时，系统应该取消或推迟该 Session 的待整理任务，并重新从最新 turn 计算 10 分钟不活跃窗口。
7. 当用户在 Memory Manager Agent 已经开始后发送新消息时，下一轮召回只应该使用已经提交成功的记忆；正在运行的整理可以继续完成，但不应该中途修改已经构造好的下一轮 LLM 上下文。
8. 系统应该设置低价值会话过滤，避免“你好”“在吗”“谢谢”等短寒暄或没有实质信息的 Session 触发 Memory Manager Agent。
9. 低价值会话过滤至少应该综合用户发言轮数、有效用户文本长度、assistant 是否执行过关键工具、是否出现明确偏好/规则/纠正/业务事实、是否加载过 skill，以及 Session 是否已有可整理候选。
10. 当 Session 没有达到最低有效轮数或最低有效信息量时，系统应该跳过整理并记录跳过原因。
11. Memory Manager Agent 的输入应该使用 Session 稳定快照，而不是单个 turn 的临时状态；输入至少包含自上次整理以来的用户消息、assistant 最终回答、关键工具调用摘要、当前用户、当前 Session、BizRole、涉及的 skill、Session 结束状态和过滤器判断结果。
12. 当对话中出现用户偏好、业务规则、工作方式、角色流程或反复纠正时，Memory Manager Agent 应该能够通过工具搜索旧记忆并写入用户或业务角色作用域。
13. 当用户主动停止、请求失败或工具执行异常导致本轮没有稳定结论时，系统可以跳过该部分内容的自动写入。
14. 当 mem0 抽取出多条记忆时，系统应该限制单次整理最大写入数量，避免噪音和 prompt 膨胀。
15. 当抽取内容过长时，系统应该截断或拒绝写入，并记录日志。
16. 当用户明确要求删除或不要记住某类信息时，系统应该尊重用户的显式要求。
17. 当一次对话只是普通使用 skill 且没有纠正、改进或稳定复用经验时，系统不应该自动写入 Skill Comment。
18. 当用户纠正某个 skill 的使用方式、输出结构、判断标准或注意事项时，Memory Manager Agent 应该允许通过工具写入该 skill 的 Skill Comment。
19. 当 agent 在执行 skill 时验证出可复用的改进经验时，Memory Manager Agent 可以通过工具写入该 skill 的 Skill Comment。
20. 当 Memory Manager Agent 判断没有值得写入的内容时，应该调用结束工具并记录简短原因。
21. Memory Manager Agent 的写入工具应该校验记录类型、scope、owner、内容长度、权限和可替换旧记录 ID，不能让模型直接修改数据库。

### 需求 4 - Memory Manager Agent 工具空间

**用户故事：** 作为开发者，我希望记忆写入和冲突消解由一个受限工具空间的记忆管理智能体处理，以便处理复杂的归属和冲突判断，同时保留系统可控性。

#### 验收标准

1. Memory Manager Agent 应该接收最近对话历史、当前用户、当前 Session、BizRole、当前 skill 和本轮执行状态作为输入。
2. Memory Manager Agent 应该只能调用系统提供的记忆工具，不应该直接访问数据库或 mem0 SDK。
3. 系统应该提供搜索工具，允许按记录类型、`scope`、`owner`、query 和状态搜索候选旧记忆或 Skill Comments。
4. 系统应该提供写入工具，支持新增、替换和补充用户记忆、业务角色记忆或 Skill Comments。
5. 系统应该提供结束工具，允许 Memory Manager Agent 在无可写内容或完成写入后结束。
6. 当 Memory Manager Agent 调用替换动作时，目标旧记忆 ID 必须来自搜索工具返回的候选结果。
7. 当 Memory Manager Agent 尝试写入 `biz_role` 记忆时，系统应该校验当前 Session 是否存在可用 BizRole。
8. 当 Memory Manager Agent 尝试写入 Skill Comment 时，系统应该校验当前轮是否存在明确 skill 上下文。
9. Memory Manager Agent 应该有最大工具调用次数，超过上限时系统应该停止写入并记录错误。
10. Memory Manager Agent 的每次工具调用结果应该可审计，包括写入原因、搜索 query、候选 ID 和最终动作。

### 需求 5 - 用户与业务角色记忆召回

**用户故事：** 作为用户，我希望 Agent 在回答前自动想起与当前任务相关的个人偏好和业务角色经验，而不是把所有记忆混在一起。

#### 验收标准

1. 当用户发送新消息时，系统应该使用当前用户消息、会话信息和当前 BizRole 上下文作为查询，召回相关用户记忆和业务角色记忆。
2. 当召回用户记忆时，系统应该只查询当前用户的 `scope=user` 记忆。
3. 当当前 Session 存在 BizRole 时，系统应该查询该 BizRole 的 `scope=biz_role` 记忆。
4. 当当前轮存在 skill 时，系统不应该把该 skill 的 Skill Comments 纳入用户消息语义召回。
5. 当用户记忆和业务角色记忆同时存在时，系统应该为两层记忆保留独立预算。
6. 当召回结果超过注入预算时，系统应该按相关性、作用域优先级、更新时间、使用次数和禁用状态综合筛选。
7. 当没有相关记忆时，系统不应该注入空记忆块。
8. 当记忆被注入时，系统应该继续持久化本轮使用的记忆引用，保证 WebSocket 流式渲染和 REST 历史加载一致。
9. 当当前用户关闭自己的全局记忆设置且 Session 未显式开启记忆时，系统不应该为该用户自动召回、注入或写入任何记忆。
10. 当当前 Session 关闭记忆设置时，系统不应该在该 Session 中召回、注入或写入任何记忆。
11. 当使用 mem0 + Chroma 召回时，系统不应该直接信任 mem0 返回的 `score`；应该把 Chroma distance 归一化为 similarity 后再做阈值和排序。

### 需求 6 - Skill Comments 附带注入

**用户故事：** 作为 skill 使用者，我希望 skill 的可复用纠正和改进经验随着 skill 内容一起提供，而不是在普通聊天中被语义召回出来。

#### 验收标准

1. 当系统加载某个 skill content 时，应该同时读取该 skill 的 active Skill Comments。
2. 当当前轮没有加载某个 skill 时，系统不应该注入该 skill 的 Skill Comments。
3. Skill Comments 不应该依赖用户当前消息做 embedding 语义召回。
4. 当 Skill Comments 超过预算时，系统应该按更新时间、重要性、手动置顶状态或禁用状态裁剪。
5. 当 Skill Comment 被禁用或删除时，后续加载 skill content 不应该再附带该 comment。
6. 当通过 REST 历史加载已发生的 skill content 事件时，系统应该能复现当时附带的 Skill Comments 展示结果。

### 需求 7 - 记忆管理弹窗

**用户故事：** 作为用户，我希望在用户菜单下直接管理 Agent 记住的内容和 skill 评论，以便随时查看、修改或删除这些上下文。

#### 验收标准

1. 当用户打开右上角用户菜单时，应该能进入记忆管理弹窗。
2. 记忆管理弹窗应该展示用户记忆、业务角色记忆、Skill Comments 三个分组或筛选入口。
3. `/memories` 路由应该继续保留，并与弹窗使用同一套数据和操作能力。
4. 用户应该可以新增、编辑、停用、启用、删除用户记忆、业务角色记忆和 Skill Comments。
5. 用户应该可以按关键词、作用域、skill、业务角色和状态筛选记忆。
6. 当用户编辑或删除用户记忆、业务角色记忆时，系统应该同步更新 blade-agent 自有记录和 mem0 后端。
7. 当用户编辑或删除 Skill Comment 时，系统应该更新 blade-agent 自有记录；不应该为了 Skill Comment 强制写入 mem0 向量库。
8. 当记忆同步 mem0 失败时，界面应该给出明确失败提示，不应该只更新其中一侧造成不可见不一致。

### 需求 8 - mem0、Chroma 与 embedding 设置

**用户故事：** 作为部署者，我希望记忆基础设施尽量零配置启动，只有必要项才暴露为环境变量。

#### 验收标准

1. 系统只应该新增必要环境变量，避免把所有 mem0、Chroma 和 embedding 参数都暴露到 `.env.example`。
2. 系统不应该提供全局禁用或跳过记忆基础设施初始化的能力。
3. Chroma 持久化目录应该固定在 Session SQLite 同一工作区生命周期下，不应该暴露独立环境变量。
4. mem0 的 LLM 配置默认复用主模型配置，不应该新增重复的 LLM 环境变量。
5. embedding provider、model、base URL、API key 引用和维度应该写在版本化 YAML 中，不应该继续堆到 `.env`。
6. YAML 应该包含 `version: 1`，并支持 `mode: auto | vector | lexical`。
7. 当 `mode=auto` 且外部 embedding 配置完整可用时，系统应该优先使用 mem0 + Chroma。
8. 当 `mode=auto` 且外部 embedding 未配置时，系统应该使用内置 lexical/BM25 fallback，仍保持记忆系统可用。
9. 当 `mode=vector` 但外部 embedding 配置缺失或不可用时，系统应该启动失败并给出可操作错误。
10. Docker 镜像不应该为了记忆功能预下载本地 Gemma embedding fallback。

### 需求 9 - 用户与 Session 记忆开关

**用户故事：** 作为用户，我希望自己决定是否在全局或单个 Session 中启用记忆，以便在敏感任务中临时关闭记忆使用。

#### 验收标准

1. 系统应该提供用户级记忆设置，控制该用户默认是否使用记忆。
2. 系统应该提供 Session 级记忆设置，控制单个 Session 是否使用记忆。
3. 当用户级记忆设置关闭时，新建 Session 应该默认关闭记忆。
4. 当用户级记忆设置开启时，新建 Session 应该默认开启记忆，除非用户在创建或 Session 设置中显式关闭。
5. 当 Session 级记忆关闭时，该 Session 不应该召回、注入或写入任何记忆，也不应该附带或写入 Skill Comments。
6. 当用户级记忆关闭但某个已有 Session 显式开启时，系统应该以 Session 级设置为准，允许该 Session 使用记忆。
7. 关闭用户级或 Session 级记忆时，已有记忆应该保留，不应该自动删除。

### 需求 10 - 与 BizRole/RoleSetup 集成

**用户故事：** 作为使用 Solution 的用户，我希望选择业务角色后，Agent 能使用该角色对应的共享记忆。

#### 验收标准

1. 当 SessionSetup 中存在当前 BizRole 标识时，记忆系统应该能读取该标识。
2. 当当前用户没有选择 BizRole 且 Solution 只有一个 BizRole 时，系统应该使用自动选择后的 BizRole。
3. 当当前用户没有可用 BizRole 时，系统不应该召回或写入业务角色记忆。
4. 记忆系统不应该实现 BizRole 白名单、admin 配置或角色选择 UI；这些能力由 Solution/BizRole 功能提供。
5. 当当前 Session 没有 BizRole 时，mem0 记忆功能仍应该支持用户记忆，skill 内容加载仍应该支持 Skill Comments。

### 需求 11 - 权限与安全

**用户故事：** 作为用户，我希望自己的记忆不会被其他用户看到，同时共享记忆的影响范围清晰可控。

#### 验收标准

1. 所有用户记忆接口必须以当前认证用户作为权限边界。
2. 用户不能通过请求参数读取或修改其他用户的 `scope=user` 记忆。
3. 业务角色记忆只能在当前用户可使用的 BizRole 范围内展示和召回。
4. Skill Comments 只能按当前可见 skill 展示，并且只在加载对应 skill content 时附带。
5. 禁用的记忆不应该参与自动召回，禁用的 Skill Comments 不应该附带或注入。
6. 手动新增、自动写入和 mem0 同步都应该执行内容长度和数量限制。
7. 日志不应该输出完整敏感记忆内容；需要排查时只记录 ID、作用域、长度和错误类型。

### 需求 12 - 兼容与失败显式化

**用户故事：** 作为开发者，我希望引入 mem0 后不破坏现有非记忆功能，同时在记忆基础设施异常时尽早暴露问题。

#### 验收标准

1. 当用户级或 Session 级记忆设置关闭时，现有非记忆功能应该保持通过。
2. 当 mem0、Chroma 或 embedding 不可用时，系统应该启动失败，不应该静默绕过记忆能力。
3. 历史 SQLite 记忆不需要迁移到 mem0。
4. 旧记忆管理 API 的基本语义应该保留，包括列表、详情、编辑、删除、启停和批量操作。
5. 当 mem0 与自有记录同步失败时，请求应该返回明确错误，不应该只更新其中一侧。

### 需求 13 - 测试覆盖

**用户故事：** 作为开发者，我希望这个高影响功能有足够测试，避免记忆串用、同步不一致或 UI 管理回归。

#### 验收标准

1. 后端应该覆盖用户级和 Session 级记忆关闭时的兼容行为。
2. 后端应该覆盖 mem0 初始化、写入、召回和同步失败报错。
3. 后端应该覆盖用户记忆、业务角色记忆和 Skill Comments 的权限和预算隔离。
4. API 测试应该覆盖用户记忆、业务角色记忆和 Skill Comments 的新增、列表、编辑、删除、启停和筛选。
5. 后端应该覆盖 10 分钟不活跃阈值、活跃 Session 不整理、新用户消息推迟整理、后台任务未完成不整理和低价值会话跳过。
6. 前端应该通过 typecheck 和 lint。
7. 前端应该有人工冒烟清单，覆盖用户菜单弹窗、`/memories` 路由和三类分组筛选。
8. 如果 Chroma 或本地 embedding 依赖无法在 CI 稳定运行，测试应该使用 fake mem0 client 或 adapter mock 覆盖业务语义。
9. 后端应该覆盖 mem0 + Chroma distance 归一化，确保无关查询不会因为 mem0 score bug 被错误注入。
10. 后端应该覆盖 Skill Comments 不参与用户消息语义召回，只随对应 skill content 加载附带。
11. 后端应该覆盖 Memory Manager Agent 的工具调用上限、替换 ID 校验、无记忆时调用结束工具和共享作用域权限校验。
