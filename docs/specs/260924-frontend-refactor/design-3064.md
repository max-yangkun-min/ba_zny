# #3064 studio、技能、方案、知识库页面：短设计

跟踪：#3064（父项 #3057）。本文件只记落点与关键取舍，验收表以 issue 正文为准。行为不变：只换实现，不增删功能。

## 1. 范围

`components/studio/`（app-dev 除外）、`components/skill-editor/`、`components/editor/`、`components/solution-generate/`、`components/knowledge/`、`components/elite-design/`、`layouts/solution-app/`、`layouts/dynamic-solution-layout/`、`pages/{SkillCreatorPage,SolutionGeneratePage,SolutionsPage,KnowledgeBasesPage,KnowledgeBaseDetailPage,EliteDesignStudioPage}.tsx`、`stores/{skill-creator-store,solution-generate-store}.ts`。

## 2. 共用落点

| 落点 | 内容 | 谁用 |
| --- | --- | --- |
| `@blade-hq/ui/composites/confirm-dialog` | `useConfirmDialog()`：返回 `confirm(options) => Promise<boolean>` 与要渲染的 `dialog` 元素，内部是 AlertDialog。原生 `confirm()` 的调用点改成 `await confirm({...})`，写法仍是一行，不用每处自己养开合状态 | 本领域；其它领域可直接复用 |
| `components/common/IconPickerPopover.tsx` | 图标选择器（Popover + 网格），替换 `ProdAgentPage` 的手写下拉；`QuickScenarioCards` 那份由 #3065 换成它 | 本领域、#3065 |
| `lib/query-keys.ts` | 新增本领域 key：`sessions.file`（会话文件文本，`["session-file", id, path]`，与 event-bridge 的失效形状一致）、`skills.*`、`solutions.*`、`prodSolutions.*`、`prodAgents.*`、`knowledge.*`、`eliteDesign.*` | 本领域 |
| `stores/workbench-store.ts` | 编辑工作台状态的一份实现（见 §4） | 技能编辑、方案编辑 |

原生 `alert()` 改 sonner `toast`（`main.tsx` 已挂 Toaster）；原生 `<select>` 改 `composites/select`。

## 3. 请求治理

- **skill-info**：`hooks` 形态的 `useSkillInfo(sessionId)`（`components/skill-editor/use-skill-info.ts`）是唯一读法，六个调用点改用它。`SkillTestPanel` 在点击时 `apiFetch` 直取改为 `queryClient.fetchQuery(skillInfoQueryOptions)`，缓存新鲜时不再发请求。
- **SKILL.md 一份缓存**：技能可视化读 `queryKeys.sessions.file(id, "skill_data/SKILL.md")`；编辑器（`editor-store` 的打开与刷新）改经 `queryClient.fetchQuery` 读同一个 key，文件变化时 event-bridge 失效这个 key、编辑器刷新复用同一次在途请求。保存成功后 `setQueryData` 写入已保存内容，不再失效重拉。删除 `["skill-content"]` key 与 `main.tsx` 里对它的失效。
- **SolutionResourceView 3 秒手写轮询**：解析上传文件后等 `solution_name/skills/` 出现新目录。改为监听 `blade:workspace-files-changed`（服务端 workspace watcher 推送，带路径）触发同一段 diff 检查；两分钟超时兜底保留。
- **知识库详情 5 秒轮询**：知识库在 Hub 侧，没有 socket 推送，文档表轮询保留（只在有文档索引中或入队后的强制窗口内）；库头详情不再同频轮询，改为文档状态签名变化时失效一次。请求减半。
- **专业设计 EliteDesign**：10 秒全量 `listSessions` 去掉轮询，改为本页新建会话后失效；spec 的 2.5 秒快轮询改为「打开会话时加载一次 + `blade:workspace-files-changed` 命中 `product-spec/` 时加载 + 流式结束时补一次」，串行与中止逻辑保留。spec.json + 每屏 HTML 的 N+1 需要后端聚合接口，记到 #3066，不在前端硬凑。
- 其余 key 迁到工厂；形状与原来一致或统一 ID 为字符串，其它领域在用的 key（`agent-board`、`file-tree`、`checkpoints`、`app-dev`）不动。

## 4. store 合并

`skill-creator-store` 与 `solution-generate-store` 的公共部分（左侧工作区 Tab、选中资源、详情面板、测试会话）收成 `stores/workbench-store.ts` 里的 `createWorkbenchStore()`，两个编辑器各建一个实例（状态互不串，与现在一致）。工作区 Tab 统一为 `"definition" | "test"`。方案编辑独有的技能库记录（技能管理 Tab、导入/本地上传标记，持久化到 localStorage）移到 `components/solution-generate/skill-library-store.ts`，localStorage 键名不变。未被读取的字段（`activeView`、`resourceViewTab`、`visualizationSubTab`、`resourceSearchQuery`）删除。

## 5. 组件与拆分

- 手写弹层/菜单/下拉 → Popover / DropdownMenu / Command：`SkillRewindPicker`（Popover + Command，锚点用虚拟元素）、`SolutionsPage` 角色菜单、`ProdAgentDesignPage` 的 `LayoutMenu`、`ProdAgentPage` 图标选择与 Solution 下拉、`SkillsPage` 加载遮罩等。
- 手写 Tabs / 开关 → Tabs / Switch / ToggleGroup。
- 裸 `<button>`：工具栏、对话框底部等「按钮」语义的换 `Button`（保留原有尺寸与配色类，经 `cn` 覆盖变体默认值）；列表行、卡片、树节点这类整行可点的结构元素保留原生 `button`，它们不是设计系统里的按钮。
- 超过 800 行的文件按职责拆子组件与 hook：`SolutionFlowView`、`ProdSolutionPage`、`ProdAgentPage`、`SolutionResourceView`、`SkillCreatorPage`。
- 颜色：`[hsl(var(--x))]` 任意值用 codemod 改成语义类（只改 theme.css 注册过的变量，括号内写错透明度的无效写法原样保留以免改变现有视觉）；本领域不再使用的 `app.css` 主题补丁删除。

## 6. 不做

- Solution 布局类型增删、技能/方案业务提示词（SKILL.md、solution.yaml）。
- `SkillCombobox`（settings，#3062）、`MemberPicker`（app-dev，#3063）、`QuickScenarioCards`（home，#3065）。
- 需要后端新接口的 N+1。

## 7. 验收

typecheck / lint / vitest、`dist:check`、e2e-sdk、插件构建；box 上截图基线（skills、knowledge 三种主题）与请求基线 S1–S3 对比，其余本领域页面人工走查浅色/深色。
