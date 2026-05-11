# 实施计划

## 阶段 1：后端

- [ ] 1. 新增 `POST /api/memories` 路由
  - 在 `server/src/blade_agent/server/routes/memories.py` 增加 `MemoryCreateBody` Pydantic 模型
  - 增加 `create_memory()` 路由函数，复用 `MemoryStore.add()`，硬编码 `source_session="manual"`
  - 返回 `201 Created` + `MemoryResponse`
  - _需求：3, 5, 6_

- [ ] 2. 后端单元测试
  - 在 `tests/test_server_memories.py` 追加：`test_create_memory_success` / `test_create_memory_validates_content_length` / `test_create_memory_requires_login` / `test_create_memory_then_appears_in_list` / `test_created_memory_is_injectable`
  - 运行 `uv run pytest tests/test_server_memories.py`
  - _需求：3, 5, 6_

## 阶段 2：前端 API 客户端

- [ ] 3. 在 `web/packages/core/src/api/memories.ts` 增加 `createMemory()` 与 `MemoryCreateBody` 类型
  - 复用 `apiFetch`
  - _需求：3_

## 阶段 3：前端 UI

- [ ] 4. 实现 `MemoryCreateDialog` 组件
  - 新建 `web/apps/web/src/pages/memory/MemoryCreateDialog.tsx`（如目录不存在则创建）
  - 包含 textarea / select / input 三个表单字段，校验 + 错误提示
  - 复用 `HeaderActions.tsx` 的模态样式（遮罩 + 容器）
  - 通过 `useMutation` 调用 `memoriesApi.createMemory`
  - 成功后调用 `onCreated()` 并关闭弹窗；失败在弹窗内展示错误
  - 严格遵守 CLAUDE.md：不滥用 useEffect/useRef；表单状态用 useState
  - _需求：3, 6_

- [ ] 5. 在 `MemoriesPage.tsx` 接入新增入口
  - 顶部标题区右侧加 "新增记忆" 按钮（`Plus` 图标）
  - 加 `createOpen` 状态控制弹窗
  - 渲染 `<MemoryCreateDialog>`
  - 成功回调中调用 `invalidate()`
  - _需求：3_

- [ ] 6. GlobalHeader 用户菜单加入口
  - 修改 `web/apps/web/src/components/layout/HeaderActions.tsx`
  - 引入 `useLocation` from wouter
  - 在"设置"与"切换主题"之间插入"我的记忆"菜单项
  - 选择合适的 lucide-react 图标（`BookMarked`）
  - _需求：1_

## 阶段 4：联调与验收

- [ ] 7. 启动后端 + 前端，人工冒烟测试
  - 从用户菜单进入 `/memories`
  - 点击"新增记忆"，填表保存，验证列表出现新条目（顶部）
  - 表单校验：空内容 / 501 字
  - 编辑、停用/启用、删除新建记忆，确认与自动记忆行为一致
  - 刷新页面新条目仍在；其他用户看不到（手动模拟双账号或 SQL 抽查）
  - _需求：2, 3, 4, 5_

- [ ] 8. 代码质量检查
  - 后端：`uv run ruff check server/src/ tests/`
  - 前端：`cd web && pnpm lint && pnpm typecheck`
  - 单文件行数：确认 `MemoriesPage.tsx` 与 `routes/memories.py` 未超 1500 行
  - _需求：6_

## 阶段 5：提交

- [ ] 9. 生成提交信息（不自动执行 commit）
  - 推荐 commit：`feat(memory): 用户菜单新增记忆入口与手动创建能力`
  - 描述按 CLAUDE.md 规则：小改动不写描述
  - _需求：全部_

## 不在本次范围

- 自动抽取流程（`should_extract` / `extract_memories`）改动
- 记忆评分算法调整
- 记忆导入导出
- 记忆使用统计的可视化
