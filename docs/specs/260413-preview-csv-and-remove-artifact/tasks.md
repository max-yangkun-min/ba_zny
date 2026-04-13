# 实施计划

- [x] 1. 删除 Artifact 工具
  - **文件**：`host/src/blade_agent/host/tool_host/builtin.py`、`tests/test_tool_providers.py`、`web/packages/core/src/components/chat/display-utils.ts`
  - **做什么**：移除 Artifact ToolSpec 定义、Provider 中的 Artifact 分支、Artifact 直接调用相关测试、前端 display 映射。**保留** Write 自动发出 artifact:created 事件的测试。
  - **完成标准**：`uv run pytest tests/test_tool_providers.py tests/test_server_bridge.py` 全绿；`cd web && pnpm typecheck && pnpm lint` 全绿；grep 不再有 `Artifact` 工具名（事件名 `artifact:created` 保留）。
  - **关联决策**：D-01, D-02

- [x] 2. CSV 表格化预览
  - **文件**：`web/packages/core/src/stores/ui-store.ts`、`web/packages/core/src/api/socket.ts`、`web/apps/web/src/components/preview/PreviewPanel.tsx`、`web/apps/web/package.json`、`web/apps/web/src/components/preview/CsvPreview.tsx`(新建)
  - **做什么**：PreviewTarget 类型增加 `csv`；socket 的 `resolveArtifactType` 识别 `text/csv`/`csv`；PreviewPanel 加 `case "csv"`；新增 CsvPreview 用 papaparse 解析并渲染表格（表头加粗 + 斑马纹 + 双向滚动）；解析失败回退纯文本。
  - **完成标准**：`cd web && pnpm install && pnpm typecheck && pnpm lint` 全绿；手动启动后 LLM 写 CSV 文件能看到表格预览（含逗号转义、引号字段正确解析）。
  - **关联决策**：D-03, D-04
