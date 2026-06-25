# 技术设计：MEDIA 文件卡片

## 架构概览

```
智能体输出文本（含 "MEDIA:/root/智能助手工作空间/<sid>/report.pdf" 行）
   │  （走现有 loop:turn / llm:content:delta 事件，无需改后端事件）
   ▼
AssistantText → MarkdownContent (已持有 sessionId prop)
   │  预处理：collapseMediaTags() 把 MEDIA 行替换成 <blade-file-card> 自定义标签
   ▼
Streamdown 渲染 → 注册的 FileCardComponent 组件
   │  点击主体 → resolveSessionFilePreviewTarget + useUiStore.pushArtifact（右侧预览）
   │  点击下载 → getAuthedUrl(getSessionFilePath(sid, relPath)) 触发浏览器下载
   ▼
右侧预览面板（PreviewPanel，现成，零改动）
```

**核心判断：后端 REST/事件层零改动。** 文件读取走已存在的 `GET /api/sessions/{id}/files/{path:path}`（`server/routes/sessions.py`），预览/下载基础设施（`resolveSessionFilePreviewTarget`、`useUiStore.pushArtifact`、`getAuthedUrl`、`getSessionFilePath`）全部现成。唯一后端改动是提示词文案。

## 技术栈

- 前端：React 19 + Streamdown（markdown 渲染）+ Zustand（`useUiStore`）+ Biome（line width 100，双引号，无分号）
- 复用已有库函数（均从 `@blade-hq/agent-kit/react` 或包内相对路径可达）：
  - `resolveSessionFilePreviewTarget(sessionId, filePath, fileName?)` → `web/packages/agent-kit/src/react/lib/session-file-preview.ts`
  - `useUiStore` 的 `pushArtifact` / `setActiveRightTab` → `web/packages/agent-kit/src/react/stores/ui-store.ts`
  - `getAuthedUrl` → `web/packages/agent-kit/src/react/api/client.ts`
  - `getSessionFilePath(sessionId, filePath)` → 现有 session 文件路径辅助（与 `session-file-preview.ts` 同源，按现有代码复用）

## 文件清单与改动意图

### 前端（web）

1. **新增** `web/packages/agent-kit/src/react/components/markdown/FileCardComponent.tsx`
   - 一个内联文件卡片组件，接收 `data-rel-path`（相对 workspace 的路径）与 `data-name`（文件名）属性，sessionId 从 `useCardContext()`（现有，`AssistantText` 通过 `CardContext.Provider` 提供）获取。
   - 卡片主体可点击：调用 `resolveSessionFilePreviewTarget(sessionId, relPath, name)` 得到 `PreviewTarget`，`useUiStore.getState().pushArtifact(target)` 打开预览，并 `setActiveRightTab("preview")` 切到预览标签。点击期间可显示轻量 loading。
   - 卡片右侧「下载」按钮：用 `getAuthedUrl(getSessionFilePath(sessionId, relPath))` 生成带鉴权的 URL，创建 `<a download>` 触发下载（参考同文件 `CodeBlockPre` 的下载按钮交互与 lucide 图标风格）。
   - 外观：圆角边框卡片，左侧文件类型图标（按扩展名选 lucide 图标，如 `FileText`/`FileSpreadsheet`/`Image`/`File`），中间文件名，右侧下载图标按钮。文案用中文业务语言。沿用现有 `hsl(var(--...))` 主题变量配色。
   - 不要用裸 `useEffect`/`useRef` 做数据请求；预览解析在点击回调里 await 即可。

2. **修改** `web/packages/agent-kit/src/react/components/markdown/MarkdownContent.tsx`
   - 新增预处理函数 `collapseMediaTags(children, sessionId)`：按 Hermes 风格的**逐行**正则识别 MEDIA 行（参考 `/^[ \t]*[\`"']?MEDIA:[ \t]*(\S+?)[\`"']?[ \t]*$/`，多行模式逐行匹配；`MEDIA:` 大小写敏感）。对每个命中的绝对路径：
     - 用 `stripWorkspacePrefix(absPath, sessionId)` 尝试剥离 `/root/智能助手工作空间/<sessionId>/` 前缀得到相对路径；
     - 命中前缀 → 替换该行为 `<blade-file-card data-rel-path="<encodeURIComponent(relPath)>" data-name="<basename>"></blade-file-card>`；
     - 未命中前缀（workspace 外）→ 保持原行不变（D-02）。
   - 在 `resolvedChildren` 的 useMemo 链中接入这一步：现有顺序是 `resolveSessionImageMarkdown` → `collapseInlineToolCalls`，在其间或之前插入 `collapseMediaTags`（仅当 `sessionId` 存在时）。
   - 在 `resolvedAllowedTags` 加入 `[FILE_CARD_TAG]: ["data-rel-path", "data-name"]`。
   - 在 `resolvedComponents` 注册 `[FILE_CARD_TAG]: FileCardComponent`。
   - 常量：`const FILE_CARD_TAG = "blade-file-card"`；workspace 目录名常量 `const AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"`（与 host/container_paths.py 一致），`stripWorkspacePrefix` 据此与 sessionId 拼出前缀 `/root/${AGENT_WORKSPACE_DIR_NAME}/${sessionId}/` 做剥离；同时容错路径已是相对路径或前缀末尾无斜杠的情况。

> 实现细节（组件内部结构、图标选择、loading 呈现等）由 Codex 自主决定，遵循上面这两个文件现有的写法与 Biome 风格即可。

### 后端（host）— 仅提示词

3. **修改** `host/src/blade_agent/host/orchestrator/prompt.py`
   - 在基础系统提示词 `DEFAULT_BASE_PROMPT_COMMON`（约第 28-36 行）末尾追加下面这段 MEDIA 约定。放在 base common 是为了让所有干活会话（含无 skill 工具的会话）都包含；planning 模式只读、很少产文件，包含此约定亦无害。
   - **提示词定稿文案（逐字使用，不要改写）：**

```
## 向用户展示文件

当你产出了一个文件（如报告、表格、图片、PDF）并希望用户能查看或下载它时，在回复中**单独用一行**输出：

MEDIA:<文件的绝对路径>

例如：

MEDIA:/root/智能助手工作空间/<session_id>/财务分析报告.pdf

规则：
- 这一行必须独占一行，`MEDIA:` 后紧跟文件的绝对路径，中间不要加多余文字。
- 只能引用当前会话工作目录（`/root/智能助手工作空间/<session_id>/`）内真实存在的文件。
- 用户界面会把这一行渲染成一张文件卡片，用户点击即可在右侧预览并下载该文件。
- 不要用它引用工作目录之外的系统文件。
```

## 流式 / 历史一致性

MEDIA 文本同时存在于流式 `llm:content:delta` 累积出的文本和 REST 历史的 message 文本中，两条通道都经过同一个 `AssistantText → MarkdownContent`，因此 `collapseMediaTags` 对二者一视同仁，渲染结果一致（满足需求 1.5）。流式途中 MEDIA 行可能尚未成行——这与现有 `collapseInlineToolCalls` 面对未闭合 `<tool_call>` 的处境相同，按行正则在未成行时不命中、成行后命中，可接受。

## 测试策略

- 前端 typecheck + Biome lint（`cd web && pnpm typecheck && pnpm lint`）。
- 手动验证（有 browser 工具时由 Claude 端到端跑）：智能体回复含 MEDIA 行 → 出现卡片 → 点击预览 → 点击下载；workspace 外路径不出卡片。
- 后端 `uv run pytest`（提示词改动不应破坏现有测试）；如有提示词快照测试需同步更新。

## 安全考虑

- 路径范围受 D-02 限制，前端只对 workspace 前缀内路径出卡片；files API 后端本身有 `_resolve_sandbox_path` 防目录穿越（现成）。
- 下载 URL 经 `getAuthedUrl` 注入鉴权，沿用现有机制。

## 不做的事（scope 边界）

- 不改后端 REST 路由、事件投影、Socket 事件结构。
- 不新增环境变量、不新增预览类型。
- 不支持 workspace 外的任意绝对路径（D-02）。
- 暂不在 MEDIA 行内联于句子中间的形态（仅独占一行，对齐 Hermes TUI 的 `MEDIA_LINE_RE`）。
