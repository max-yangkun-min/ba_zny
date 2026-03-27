# 实施计划

- [x] 1. 后端：system-reminder 过滤 + 树结构数据返回
  - 在 `session.py` 新增 `_is_system_reminder()` 和 `_extract_text()` 辅助函数
  - 修改 `list_user_checkpoints()` 返回 `{nodes, leaf_id}`，每个 node 包含 `parent_id`
  - 使用路径压缩缓存实现 `find_user_ancestor()`
  - 修改 `engine.py` 的 `list_checkpoints()` 适配新返回格式
  - 在 `tests/test_resume.py` 新增测试：system-reminder 过滤、parent_id 正确性、分支场景下 leaf_id
  - _需求：4、5_

- [x] 2. 前端依赖安装 + API 类型更新
  - 在 `web/apps/web/package.json` 添加 `react-d3-tree`、`@radix-ui/react-alert-dialog`、`@radix-ui/react-tooltip`
  - 运行 `pnpm install`
  - 更新 `web/packages/core/src/api/sessions.ts` 中 `getSessionCheckpoints` 的类型定义，适配 `{nodes, leaf_id}` 响应
  - _需求：2_

- [x] 3. 前端 store：rewindDrafts + streaming 读取
  - 在 `web/packages/core/src/stores/session-store.ts` 新增 `rewindDrafts: Record<string, string>` 和 `setRewindDraft(sessionId, text)`
  - 修改 `web/packages/core/src/api/socket.ts` 的 `session:rewind` 处理器：invalidate `["checkpoints", sessionId]` 缓存
  - _需求：3、4_

- [x] 4. 前端 UI：SessionDetail 迷你概览 + HistoryDrawer 抽屉
  - 重构 `SessionDetail.tsx`：改为迷你概览（标题改「历史回溯」、帮助图标、当前位置、分支数、查看历史按钮）
  - 新增 `HistoryDrawer.tsx`：侧边抽屉组件，包含 react-d3-tree 树形图
  - 实现 `buildTreeData()` 数据转换（含孤儿节点提升、环检测）
  - 实现自定义节点渲染（纯 SVG 圆点 + 短文本、活跃链高亮）
  - streaming 时从 `useChatStore` 读取状态，禁用交互
  - _需求：1、2、6_

- [x] 5. 前端 UI：确认弹窗 + rewind 执行 + 回填
  - 在 `HistoryDrawer.tsx` 中集成 AlertDialog 确认弹窗
  - 点击非活跃节点 → 弹窗确认 → 调用 `rewindSession` → 写 `rewindDraft` → 关闭抽屉
  - 点击活跃节点不弹窗
  - 确认按钮 loading 状态防重复
  - 修改 `ChatInput.tsx` 消费 `rewindDraft`，使用 `insertContent({ type: "text" })` 回填
  - _需求：3、4_

- [x] 6. 自动化验证
  - 运行后端测试 `uv run pytest tests/test_resume.py`
  - 运行后端 lint `uv run ruff check core/src/ server/src/ tests/`
  - 运行前端 lint `cd web && pnpm lint`
  - 运行前端 typecheck `cd web && pnpm typecheck`
  - _需求：全部_
