# 实施计划

> 基于修订后的技术设计，按 Phase 0 → Phase 1 → Phase 2 → Phase 3 顺序推进。
> Phase 0 恢复 PR #298 基线能力，后续 Phase 在恢复后的链路上增量实现新需求。

## Phase 0：恢复 PR #298 记忆链路

- [ ] 1. 新增 MemoryInjectionCoordinator
  - 新建协调层，封装注入模式判断（`general_only` / `skill_and_general`）
  - 调用 MemoryStore 分别获取技能记忆和通用记忆
  - 按"技能在前、通用在后"规则构造注入文本，总数不超过注入上限
  - 返回 `InjectionResult`（injected / skill_memories / general_memories / text）
  - 验证：
    - 为 Coordinator 补单元测试，覆盖 `general_only`、`skill_and_general`、技能不足后补通用三种路径
    - 断言返回的 `injected` 顺序始终为“技能记忆在前、通用记忆在后”
    - 断言返回的 `text` 在空集合时为空字符串，非空时包含预期记忆内容且总条数不超过上限
  - _需求：1-1, 1-2, 1-3, 1-5_

- [ ] 2. 恢复主对话入口的记忆注入
  - 在 `ChatOrchestrator` 中接入 MemoryInjectionCoordinator
  - 无技能时注入通用记忆到 system prompt
  - 有明确技能时注入技能记忆 + 通用记忆
  - 注入后调用 `increment_hit_count` 更新命中
  - 验证：
    - 补 `ChatOrchestrator` 集成测试，断言无技能时 system prompt 仅包含通用记忆
    - 断言有技能时 system prompt 包含“技能记忆 + 通用记忆”，且技能记忆文本出现在通用记忆之前
    - 断言注入完成后 `increment_hit_count` 被调用，命中 id 与实际注入的记忆 id 一致
  - _需求：1-1, 1-2_

- [ ] 3. 恢复技能读取路径的记忆注入
  - `GetSkillContent` 成功命中技能时，通过 Coordinator 附带技能相关记忆块
  - 技能记忆在前，通用记忆在后
  - 验证：
    - 补 `SkillToolProvider` 测试，调用 `GetSkillContent` 后断言返回 payload 含记忆块字段
    - 断言该记忆块同时包含技能记忆与通用记忆时，技能记忆排在前面
    - 断言技能未命中或无记忆时，不会错误附带其他技能的记忆
  - _需求：1-3, 1-6_

- [ ] 4. 恢复 fork / 子 agent 的记忆继承
  - 子 agent 绑定 `skill_id` 时注入该技能记忆 + 通用记忆
  - 子 agent 未绑定 `skill_id` 时注入通用记忆
  - 通过 Coordinator 统一处理，避免 fork 路径独立拼接逻辑
  - 验证：
    - 补 fork 路径集成测试，断言带 `skill_id` 的子 agent 能收到技能记忆 + 通用记忆
    - 断言不带 `skill_id` 的子 agent 仅收到通用记忆
    - 断言 fork 路径不再直接拼接记忆文本，而是通过 Coordinator 统一产出
  - _需求：8-2, 8-5_

- [ ] 5. 恢复对话结束后的记忆提取
  - 在 engine `_queue_post_chat_tasks` 中恢复 deferred 提取流程
  - 启发式预筛（工具报错 / 用户纠正关键词）
  - 技能检测保留 PR #298 保守语义：单技能→写入技能记忆，多技能当前轮→跳过，历史多技能但当前轮无技能→存为通用记忆
  - server（SocketBridge）和 TUI 双端接入 finalize 路径
  - 验证：
    - 补 engine 测试，断言预筛未命中时不会排队提取
    - 断言单技能轮次最终写入 `skill_name=<当前技能>` 的记忆，多技能当前轮不写入技能级记忆
    - 断言“当前轮无技能 + 历史多技能”时写入通用记忆
    - 分别验证 server 与 TUI/CLI 路径都能在 chat 结束后调用 finalize
    - 断言 `ENABLE_MEMORY=false` 时整个提取链路不触发：不排队、不调用提取 LLM、`memories` 表无新增写入
  - _需求：8-4_

- [ ] 6. 新增 `detect_latest_skill_for_injection`
  - 仅供注入使用，返回当前上下文最后一个明确生效的技能
  - 与提取阶段的 `detect_skill_from_messages` 分离，注入偏积极、提取偏保守
  - Coordinator 在注入时调用此方法判断当前技能上下文
  - 验证：
    - 补单元测试覆盖“单技能”“多技能切换”“无技能”“Agent 与 GetSkillContent 混合调用”四类消息序列
    - 断言多技能切换时返回最后一个明确生效的技能
    - 断言该方法不会影响现有 `detect_skill_from_messages` 的返回语义
  - _需求：1-7_

- [ ] 7. Phase 0 回归测试
  - 主对话无技能时仅注入通用记忆
  - 主对话进入技能 A 时注入技能 A + 通用，且技能在前
  - 技能 B 记忆不因时间更近而压过技能 A 记忆
  - 子 agent 无技能时继承通用记忆
  - 子 agent 有技能时继承技能 + 通用记忆
  - 多技能轮次不写入技能级记忆
  - 验证：
    - 新增 `tests/test_memory_phase0_regression.py` 或等价回归测试文件，固定覆盖上述 6 个场景
    - 所有场景分别验证“注入内容”“命中更新”“写入结果”三类结果，不只看最终字符串
    - 作为后续 Phase 1-3 的必跑回归集
  - _需求：1-4, 8-1, 8-2_

## Phase 1：召回排序与预算控制（P0）

- [ ] 8. 数据库字段迁移
  - ALTER TABLE 增加 `last_hit_at TEXT`、`updated_at TEXT`、`disabled INTEGER DEFAULT 0`
  - 沿用 `try: ALTER TABLE ... except OperationalError: pass` 模式
  - 验证：
    - 对新库与旧库各跑一次初始化，断言迁移后字段存在且不会抛出重复列异常
    - 断言已有 `memories` 数据在迁移后仍可读取
    - 断言新字段默认值正确：`disabled=0`，`last_hit_at/updated_at` 初始为 `NULL`
  - _需求：2-2_

- [ ] 9. 实现 `list_for_injection` 替代 `list_recent`
  - 技能记忆与通用记忆分别查询（不用 `OR` 合并查询）
  - 各集合内按综合评分排序：`hit_count`（0.4）+ `last_hit_at` 近期活跃（0.35）+ `created_at` 新鲜度（0.25）
  - `hit_count` 归一化为 `MIN(hit_count, 5) / 5.0`，避免高频老记忆无限压制新记忆
  - 从未命中的记忆退化为两维度排序（新鲜度 0.6 + hit_count 0.4）
  - 追加 `disabled = 0` 过滤条件
  - 验证：
    - 构造技能记忆和通用记忆混合集，断言 `list_for_injection` 返回两个独立集合且不互相挤占 limit
    - 构造不同 `hit_count / last_hit_at / created_at` 组合，断言排序符合公式预期
    - 断言 `last_hit_at IS NULL` 的记忆走“两维度退化排序”时，不会被无条件压到结果末尾
    - 断言 `disabled=1` 的记忆不会出现在结果中
    - 断言其他技能记忆不会出现在当前技能的技能集合中
  - _需求：1-3, 1-6, 2-2, 2-3, 2-4, 2-5_

- [ ] 10. `increment_hit_count` 同步更新 `last_hit_at`
  - 每次命中同时写入 `last_hit_at = now`
  - 验证：
    - 补单元测试，断言命中后 `hit_count` 递增且 `last_hit_at` 从 `NULL` 变为当前时间
    - 对同一条记忆多次命中，断言 `last_hit_at` 会更新为更晚时间
    - 空 id 列表调用不报错且不写数据库
  - _需求：2-2, 2-3_

- [ ] 11. 淘汰机制
  - 新增 `MemoryStore.evict(user_id)` 方法
  - 单 bucket（user_id）上限 100 条，仅淘汰 `disabled = 0` 的活跃记忆
  - 按综合评分保留前 100 条，删除其余
  - 在 `add()` 成功后触发，deferred 路径中执行不阻塞用户
  - 验证：
    - 构造超过 100 条记忆的同一 bucket，断言执行后仅保留 100 条
    - 断言淘汰后保留的 100 条与 `list_for_injection` 的排序结果一致，不会出现“召回 top100”和“淘汰保留 top100”不一致
    - 断言被停用记忆不会被误删，也不会参与“活跃 100 条”的排序竞争
    - 构造两个不同 `user_id` bucket，断言淘汰不会跨用户删除
    - 通过 engine finalize 路径验证 `add()` 后会自动触发 `evict`
  - _需求：2-1, 2-5_

- [ ] 12. Coordinator 接入新排序与淘汰
  - Coordinator 内部改用 `list_for_injection` 替代 `list_recent`
  - 注入后 hit_count 更新走新逻辑
  - 验证：
    - Coordinator 测试中 mock `MemoryStore`，断言调用的是 `list_for_injection` 而非旧 `list_recent`
    - 断言注入预算优先分配给技能记忆，剩余额度再补通用记忆
    - 断言命中更新使用新 `last_hit_at` 逻辑
  - _需求：1-3, 2-4_

## Phase 2：写入去重 + 用户可见可控（P1）

- [ ] 13. 新增 `find_dedupe_candidates` 查询
  - 按 user_id + skill_name + type 过滤候选，不复用注入排序
  - 仅按基础时间范围过滤，limit=100
  - 验证：
    - 构造不同 `user_id / skill_name / type` 的记忆，断言候选只落在同一边界内
    - 断言 `disabled=1` 的记忆不会进入去重候选
    - 断言该查询与 `list_for_injection` 排序结果不同，不受召回 score 限制
  - _需求：3-1_

- [ ] 14. 实现 LLM 去重判断
  - 在 `finalize_pending_memory_extraction` 中，LLM 提取后、写入前插入去重步骤
  - 单轮多条新记忆批量合并为一次 LLM 调用
  - 重复时 update（content + updated_at），保留原 created_at，不修改 hit_count / last_hit_at
  - 不重复时正常 add
  - 验证：
    - mock LLM 返回 `duplicate=true` 时，断言只更新已有记忆，不新增新行
    - 断言更新后 `updated_at` 变化、`created_at` 保持不变、`hit_count/last_hit_at` 保持不变
    - mock LLM 返回 `duplicate=false` 时，断言新增一条记忆
    - 对单轮多条记忆，断言去重 LLM 只被调用一次或按设计的批量次数调用
    - 断言 LLM 去重调用失败（超时、异常、返回不可解析内容）时 fallback 为直接 `add()`，不会丢失本轮提取出的记忆
  - _需求：3-1, 3-2, 3-3_

- [ ] 15. MemoryStore CRUD 扩展
  - 新增 `get(id, user_id)`、`update(id, ...)`、`delete(id, user_id)`、`batch_delete(ids, user_id)`、`batch_update_disabled(ids, user_id, disabled)`
  - 所有写操作 SQL 强制附加 `AND user_id = ?`
  - 新增 `list_page(user_id, *, skill_name, type, keyword, status, offset, limit) -> (list, total)` 分页查询
  - 验证：
    - 单元测试覆盖 get/update/delete/batch/list_page 全路径
    - 断言跨用户 id 不可读、不可改、不可删
    - 断言 `list_page` 的分页 total 正确，筛选条件可组合生效
    - 断言 update 可正确更新 `content/type/skill_name/disabled`，并刷新 `updated_at`
  - _需求：5-1, 5-2, 5-4, 5-5, 6-1, 6-2_

- [ ] 16. 记忆管理 REST API
  - 新增 `server/src/blade_agent/server/routes/memories.py`
  - 挂载 `/api/memories`，沿用 sessions.py 的 `Depends(get_current_user_id)` 鉴权模式
  - `GET /api/memories` 分页列表（keyword / skill_name / type / status / offset / limit）
  - `GET /api/memories/{id}` 单条详情
  - `PUT /api/memories/{id}` 编辑（content 非空 + max 500、type 枚举）
  - `PATCH /api/memories/{id}` 停用/启用
  - `DELETE /api/memories/{id}` 删除
  - `POST /api/memories/batch` 批量操作（action: delete/disable/enable，ids 上限 100）
  - 不暴露 `user_id IS NULL` 的记忆给已登录用户
  - 验证：
    - FastAPI TestClient 覆盖所有接口的 200/400/401/404 路径
    - 断言新路由已在 server app 中注册，而不是仅存在 route 文件
    - 断言已登录用户无法访问其他用户记忆，也看不到 `user_id IS NULL` 的记忆
    - 断言编辑接口会校验空内容、超长内容、非法 type，批量接口会校验 ids 上限
  - _需求：4-6, 5-1, 5-2, 5-3, 6-1, 6-2, 6-3_

- [ ] 17. 前端记忆管理页面
  - 路由 `/memories`，新增 `MemoriesPage` 组件
  - 列表展示：内容、类型（用户反馈/试错经验）、关联技能（无则显示"通用经验"）、创建时间、最近使用
  - 搜索框 + 类型筛选 + 技能筛选 + 状态筛选（活跃/已停用）
  - 单条编辑（内容、关联技能、类型），空内容和超长内容前端校验
  - 单条/批量删除、停用/启用
  - 数据获取用 `useQuery`，写操作用 `useMutation`，页面级 state 管理筛选与选中项
  - 验证：
    - 断言前端路由已注册，访问 `/memories` 可进入页面
    - 手动或组件测试验证列表、筛选、分页、单条编辑、批量操作都能正确驱动 API
    - 断言空技能显示为“通用经验”，不会暴露 `NULL` 或内部字段名
    - 断言提交空内容、超长内容时前端会阻止提交并给出清晰提示
  - _需求：4-1, 4-2, 4-3, 4-4, 4-5, 5-3, 6-3_

## Phase 3：记忆使用可解释性（P2）

- [ ] 18. 记忆注入事件上报
  - 注入后发出 `memory:inject:done` 事件，携带 `chat_run_id`、`turn_id`、`memory_refs`（id + content_preview + skill_name）
  - 未注入时发出 `memory:inject:none` 事件
  - 验证：
    - 事件单元测试断言有注入时发出 `memory:inject:done`，无注入时发出 `memory:inject:none`
    - 断言事件 payload 一定包含 `chat_run_id`、`turn_id` 与 `memory_refs`
    - 断言 `memory_refs` 仅包含预览字段，不泄露多余内部信息
  - _需求：7-1, 7-3_

- [ ] 19. Projection 层扩展
  - `TurnProjection` 新增 `memory_refs: list[MemoryRef] | None` 字段
  - `ProjectionBuilder` 监听 `memory:inject:done` 事件，绑定到对应 assistant turn
  - 流式场景：turn 完成后补齐；历史加载：从持久化事件重建
  - 验证：
    - ProjectionBuilder 单元测试断言事件会绑定到正确 assistant turn，而非相邻 turn
    - 流式回放与历史重建分别验证一次，断言得到的 `memory_refs` 完全一致
    - 无记忆事件时 `memory_refs` 保持为空或 `None`
  - _需求：7-1, 7-2_

- [ ] 20. 前端可解释性展示
  - assistant turn 头部显示业务语言提示（"参考了该技能的历史经验" / "参考了历史经验"）
  - 点击展开记忆预览列表，支持跳转到 `/memories` 页面
  - 无记忆时不默认展示
  - 验证：
    - 组件测试或手动验证：技能记忆与通用记忆分别显示对应业务文案
    - 断言点击后能展开记忆预览列表，并可跳转到 `/memories`
    - 断言无记忆时默认不展示提示，避免噪音
  - _需求：7-1, 7-2, 7-4_

## 贯穿约束 — 边界与隔离

> 不是独立任务，而是所有任务实现时必须遵守的约束。每个任务的测试用例中覆盖。

- 所有记忆读写、治理、去重操作以 `user_id` 为第一过滤条件，不跨用户
- `skill_name` 只在同一用户边界内参与召回、去重与排序
- `disabled = 1` 的记忆不参与注入、不参与去重候选、不参与淘汰
- REST API 通过 JWT `user_id` 限制操作范围，不允许修改 `user_id IS NULL` 的记忆
- 批量操作单次上限 100 条
- _需求：8-1, 8-2, 8-3, 8-4, 8-5_
