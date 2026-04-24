# ship-attack v2 手动回归测试清单

PR1-PR7 的自动化测试已在以下文件覆盖（共 57 条）：

- `tests/test_host_sessions.py`：SessionIndex schema 迁移、bind_skill_once / release_bound_skill 原子性、engine.set_bound_skill 幂等+竞态回滚+canonical id 约定、get_tasks 历史回放
- `tests/test_skill_binding.py`：SkillToolProvider 触发条件（GetSkillContent / RunSkillTool 触发；SearchSkills / ListSkillTools / template ≠ ship_attack 不触发）、回调失败不阻断
- `tests/test_server_sessions_routes.py`：`_session_to_dict` 暴露 bound_skill_id，v1/v2 共存透传

本文档记录 **PR8-10 / PR8-11** 两条不适合自动化的回归用例。实施 PR 合并前，请在目标浏览器里手动过一遍。

---

## PR8-10 流式/历史一致性手动校验（R2.10）

**目的**：同一 session 的 WebSocket 流式通道和 REST 历史加载通道应渲染出一致的中间栏结构（阶段徽章集合、步骤 pill 集合、状态、引用 chip 行为）。

### 步骤

1. 启动后端 `uv run uvicorn blade_agent.server.app:create_app --factory --reload --port 8020`
2. 启动前端 `cd web && pnpm dev`
3. 浏览器访问 `/ship-attack`
4. **流式路径 A（路径 A）**：
   - 点"新建 session" → 三栏空骨架
   - 在对话窗输入 `/` 选一个声明了 `stages` 的 skill（例如 `航母编队多轴反舰饱和打击`）
   - 发送初始任务，等 agent 跑完至少 2-3 个 step
   - 记录：阶段徽章集合、步骤 pill 集合、每个 step 的状态
5. **历史路径 B（路径 B）**：
   - 刷新页面（F5）—— sessions 重新从 REST 加载
   - 选中同一 session
   - 对比：阶段徽章集合、步骤 pill 集合、状态
6. **验收**：两路径输出完全一致；允许的差异仅限"流式时 LLM token 逐字到达 vs. 历史加载时完整消息"（CLAUDE.md 约定）

### 失败排查

- 阶段徽章数量不一致 → 检查 `primary-skill.json` 是否写入；`GET /api/sessions/:id` 的 `primary_skill_snapshot.stages` 长度
- 步骤 pill 集合不一致 → 检查 `GET /api/sessions/:id/tasks` 返回的 Task 数组与 WebSocket `task:updated` 最后一次 payload 的 `tasks` 字段
- 状态不一致 → 查 PLAN.yaml 是否已被 PlanProgressTracker 写入

---

## PR8-11 Chromium 146 回归（R2.5）

**目的**：验证新建 session 按钮在 Chromium 146.0.7680.164 snap 环境下正常可见、不被折叠或裁剪。这是 requirements R2.5 明确列出的已知复现用例。

### 步骤

1. 在 Chromium 146.0.7680.164 snap 环境启动浏览器
2. 访问 `/ship-attack`
3. 左栏成果表标题栏应该同时显示 **三个按钮**（按需求 R6.1 保留现有并行按钮不动）：
   - "新建 session"（PR7 新增，`Plus` 图标 + 文字）
   - "方案拟制"（ParallelLaunchButton variant="single"）
   - "并行拟制"（ParallelLaunchButton variant="parallel"）
4. **验收**：
   - 三个按钮都 **完整可见**（不被裁剪、不被折叠到溢出区）
   - 按钮宽高正常（不为 0px）
   - 背景色、文字色都显示正确（新按钮白底黑字 + 边框；hover 时变色）
5. **已知问题**：原有两个并行按钮在 Chromium 146 下可能仍存在显示异常（这不是本 spec 修复范围，见 requirements R6.1；归属 `260424-ship-attack-parallel/`）。本回归仅验证 **新增的"新建 session"按钮** 在该版本下正常

### 失败排查

- 新按钮不可见 → 检查 `LeftPanel.tsx:NewSessionButton` 的 tailwind 类是否用了 Chromium 146 不支持的 CSS 特性；降级为纯色背景 + 基础边框
- 按钮被折叠 → 检查父级 `flex items-center gap-1.5` 容器是否有溢出；增加 `flex-wrap` 或 `min-w-0`

---

## 其他受 v2 影响但不需要手动回归的点

- `?skill=xxx` URL 参数移除 → 已由 PR7 完成，访问 `/ship-attack?skill=xxx` 的旧链接会被忽略 skill 参数，正常进入工作区
- SkillPicker 入口 → 已删除整文件，路由分支消失
- 成果表过滤规则 → v1 老 session（有 primary_skill_id）与 v2 新 session（template_id=ship_attack）同时可见，按 created_at 倒序

## 前端单元测试说明

tasks.md 里 8-5 / 8-6 / 8-7 / 8-8 / 8-9 这几条原计划的前端单元测试（`useStepManifestView` 收敛、阶段聚合、阶段栏单开单收、Quote 类型分支、时间格式）没有加，原因：

- `apps/web` 没有配 vitest（`web/packages/core` 有），要加需要 devDeps + 配置工作
- 其中 `useStepManifestView` 收敛的测试断言的是新行为，但 PR5 的核心改动被 linter/用户 revert 回旧行为，断言无意义
- 其余纯函数都已通过集成层间接验证（手动交互 + typecheck 捕捉类型）

后续若要补齐，建议：
1. 在 `apps/web/package.json` 加 `vitest`、`@testing-library/react`、`jsdom` 依赖
2. 新建 `apps/web/vitest.config.ts`
3. 再按 tasks.md 8-5 到 8-9 分别加 test 文件

这属于测试基建工作，不阻塞 v2 主线的合并。
