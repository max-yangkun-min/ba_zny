# 实施计划

- [ ] 1. 用户资料数据模型与服务端存储
  - **文件**：`server/src/blade_agent/server/db_models.py`、`server/src/blade_agent/server/auth.py`、`server/alembic/versions/`。
  - 新增 `user_profiles` 表，保存四个中文文本字段、`onboarding_handled` 和更新时间。
  - 所有字段可为空；保存和清除都只作用于当前认证用户。
  - 定义统一的 Unicode 字符长度限制、未知字段拒绝和中文原文保存语义。
  - **完成标准**：SQLite/PG schema、读写/skip/clear 状态测试通过；不接受请求体 user_id。
  - _需求：2、4、6_

- [ ] 2. Profile provider 与短 TTL 缓存
  - **文件**：`host/src/blade_agent/host/` 的用户资料 provider、Engine/ChatOrchestrator 注入点。
  - 实现按 user_id 的短 TTL（建议 5 秒）缓存；支持主动 invalidate。
  - 读取失败按空资料返回，日志不得包含资料正文。
  - **完成标准**：缓存命中、TTL 过期、主动失效后的下一轮读取测试通过。
  - _需求：3、6_

- [ ] 3. Profile REST API 与缓存失效桥接
  - **文件**：`server/src/blade_agent/server/routes/user_profile.py`、`server/src/blade_agent/server/deps.py`、Web API client。
  - 提供当前用户 profile GET/PUT/skip/clear；智能体和 CLI 不获得写入入口。
  - PUT/clear 成功后主动失效当前用户 provider cache。
  - **完成标准**：API 隔离、空字段保存、中文原文、失败响应和 cache invalidate 测试通过。
  - _需求：1、2、4、5、6_

- [ ] 4. 每轮 Agent Loop 动态渲染 system prompt
  - **文件**：`core/src/blade_agent/core/runtime/loop.py`、`host/src/blade_agent/host/orchestrator/prompt.py`、`host/src/blade_agent/host/orchestrator/chat.py`、fork helper。
  - 扩展 system prompt resolver，使每一轮实际 LLM 请求前都重新渲染用户背景段落。
  - Profile 只存在于内存中的 system message，不进入 user message、history 或 projection。
  - root/fork/headless/background/resume 使用正确用户主体；不得默认使用项目创建者资料。
  - **完成标准**：多轮 loop、设置更新后下一轮、fork pause/resume 和空资料测试通过。
  - _需求：3、4、6_

- [ ] 5. Web 共享资料表单与首次登录引导
  - **文件**：`web/apps/web/src/App.tsx`、`web/apps/web/src/components/`、`web/apps/web/src/agent/`。
  - 实现选择题优先表单；所有字段可不填；“其他，我来补充”选中后展开输入框。
  - 顶部展示“先让 Blade AI 更懂你”和收益说明。
  - 仅普通认证入口展示；share/embed/开发调试入口保持原行为；加载失败 fail-open。
  - **完成标准**：四项全空可以保存；skip 不保存资料；StrictMode 不重复弹窗；失败可重试。
  - _需求：1、5、6_

- [ ] 6. SettingsDialog 的“我的资料” Tab
  - **文件**：`web/apps/web/src/components/settings/SettingsDialog.tsx`、共享表单组件。
  - 增加独立 profile Tab，桌面和移动端都可访问；复用首次引导表单和中文选项。
  - 保存后刷新资料并主动失效缓存；清除资料需确认；失败时保留输入。
  - **完成标准**：设置 Tab 能回显空值/中文值、修改和清除资料，后续聊天使用最新资料。
  - _需求：5_

- [ ] 7. 不提供智能体写入能力
  - **文件**：Skill/CLI 注册和权限测试。
  - 不新增 `blade user-profile set/clear`、写入 Skill、写入工具或后台写入路径。
  - 智能体仅能通过 system prompt 获得只读用户背景。
  - **完成标准**：内置 Skill 清单、CLI 命令清单和工具 registry 不包含 profile 写入能力。
  - _需求：4、6_

- [ ] 8. 全链路验证与文档对齐
  - **文件**：相关测试和本目录 spec。
  - 验证 REST/Socket、流式/历史、root/fork/headless/background/resume、share/export/replay/rewind、A/B 用户缓存隔离、agent-client/agent-react 未新增公共能力。
  - 更新 spec 反映最终实现，运行相关 Python、Web 和 Go 验证。
  - **完成标准**：相关测试通过，PR diff 聚焦，无资料正文进入历史和公开投影。
  - _需求：1–6_
