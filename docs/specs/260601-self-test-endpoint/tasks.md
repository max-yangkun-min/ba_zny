# 实施计划

- [x] 1. 增加机器自检 Skill 工具
  - 在 `system_smoke_test_local/tools.py` 中新增 `run_system_self_check` 工具
  - 在 `system_smoke_test_registry/tools.py` 中新增 `run_system_self_check` 工具
  - 工具返回稳定 JSON，包含 `status`、`mode`、`detail`、`checks`，其中 `detail` 说明输入 prompt 和工具检查结果
  - 工具只执行无交互、短耗时、可重复的本地检查
  - 保留现有人工冒烟流程和工具，不改变用户点名 Skill 后的行为
  - _需求：需求 4_

- [x] 2. 为自检 Skill 工具添加测试
  - 添加或扩展 Skill 工具执行测试，验证 `run_system_self_check` 返回合法 JSON
  - 验证 `status=healthy`、`detail` 中的输入 prompt、工具检查结果和关键 checks 存在
  - 验证工具写入的自检产物位于注入的 `session_dir` 下
  - 验证返回内容不依赖用户输入、不触发 AskUser 或 UI 操作
  - _需求：需求 4、需求 6_

- [x] 3. 新增 host 层自检数据结构与步骤编排
  - 新建 `host/src/blade_agent/host/self_test.py`
  - 定义 `SelfTestStep` 和 `SelfTestResult`
  - 实现统一的步骤计时、异常捕获、detail 截断和结果汇总
  - 设置整体和单步骤超时
  - _需求：需求 1、需求 6_

- [x] 4. 实现大模型响应自检步骤
  - 使用 Engine 当前 `_llm` 发送固定轻量请求
  - 使用 `LLMRequestConfig(enable_thinking=False)` 降低成本
  - 验证返回非空文本或合法工具调用
  - 覆盖异常、超时、空响应失败路径
  - _需求：需求 2、需求 6_

- [x] 5. 实现 Skill Registry 连通自检步骤
  - 复用 `get_global_skill_stats` 或 SkillRegistry 现有能力
  - 区分未配置、已配置但不可连通、已配置且可连通
  - detail 中包含配置状态、连接状态和安装技能数量摘要
  - 避免因缺少用户 token 产生误导性成功或失败说明
  - _需求：需求 3、需求 6_

- [x] 6. 实现内置自检 Skill 调用步骤
  - 根据“Skill Registry 连通”结果选择自检 Skill：连通时解析 `builtin/系统冒烟测试-已连接技能商店`，未连通时解析 `builtin/系统冒烟测试-未连接技能商店`
  - 通过 ExecutionRuntime 直接调用 `run_system_self_check`
  - 使用 workspace 下 `__self_test__/workspace` 作为自检 session workspace
  - 解析工具返回 JSON，验证 `status=healthy`，把“Skill Registry 连通”的 `detail` 放入统一自检 prompt，再调用当前大模型生成智能体最终返回，并将输入 prompt 与最终返回保留在步骤 `detail` 中
  - 处理工具缺失、执行失败、非 JSON、`status=unhealthy` 等失败路径
  - _需求：需求 4、需求 6_

- [x] 7. 在 Engine 暴露自检入口
  - 在 Engine 上新增 `run_self_test()` 方法
  - 方法内部调用 host 层 self-test 编排函数
  - 保持 `engine.py` 只做薄封装，避免大文件继续膨胀
  - _需求：需求 1、需求 2、需求 3、需求 4_

- [x] 8. 新增 `GET /test` 路由
  - 新建 `server/src/blade_agent/server/routes/self_test.py`
  - 注册公开 `GET /test` 路由
  - 调用 `deps.get_engine().run_self_test()`
  - 顶层异常返回结构化 `status=unhealthy`，而不是未处理错误
  - 在 `server/src/blade_agent/server/app.py` 注册 router
  - _需求：需求 1、需求 5_

- [x] 9. 添加服务端路由测试
  - 测试 `GET /test` 成功时返回 `service=blade-agent` 和 `status=healthy`
  - 测试步骤失败时 HTTP 仍返回 200 且响应体 `status=unhealthy`
  - 测试顶层异常时返回结构化失败结果
  - 确认 `/api/health` 行为不变
  - _需求：需求 1、需求 5、需求 6_

- [x] 10. 添加 host 自检单元测试
  - 使用 fake LLM 验证大模型成功和失败路径
  - 使用 fake SkillRegistry 验证 registry 状态分支
  - 使用 fake ExecutionRuntime 验证 Skill 调用成功和失败路径
  - 验证异常 detail 被截断且不包含敏感字段
  - _需求：需求 2、需求 3、需求 4、需求 6_

- [x] 11. 运行验证命令
  - 运行相关 Python 单元测试
  - 运行 `uv run ruff check core/src/ host/src/ server/src/ tests/`
  - 必要时运行更大范围 `uv run pytest`
  - 确认单个 Python 文件仍不超过 1500 行
  - _需求：需求 6_

- [x] 12. 更新任务状态和最终说明
  - 在实现过程中同步更新本任务文档状态
  - 最终说明包含变更文件、简化点、验证结果和剩余风险
  - 不执行 git commit，只生成建议提交信息
  - _需求：需求 1、需求 6_
