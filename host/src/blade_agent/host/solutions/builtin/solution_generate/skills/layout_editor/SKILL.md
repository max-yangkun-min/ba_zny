---
name: layout_editor
description: "当用户明确需要精细设计 Solution 专属业务界面时，按目录标准编写和校验动态布局"
summary: "精细设计 Solution 界面"
---

## 何时使用

默认先推荐现有布局类型，不要主动创建或修改 `solution_name/layout/`。

只有当用户明确提出需要精细设计专属业务界面时，才使用本技能，例如：

- “给这个 Solution 做一个专属页面”
- “我要定制工作区的表单、看板和预览区域”
- “这个界面需要按我的业务流程重新设计”
- “编辑 layout”
- “默认布局不够，我要自定义业务界面”

如果用户只是需要选择界面形态，优先推荐默认布局或现有布局类型：

- `default`：通用对话式工作区，适合大多数 Solution。
- `chat-preview`：左侧对话、右侧预览，适合报告、网页、文件预览。
- `chat-only`：纯对话，适合轻量问答和咨询。
- `solution-app`：带列表、创建页和工作流入口，适合任务型业务应用。
- `custom`：使用 `solution_name/layout/` 的专属业务界面；只有精细设计时才使用。
- `skill-editor`：技能编辑场景专用，普通业务 Solution 不优先推荐。

本技能只处理 `solution_name/layout/` 下的业务界面代码，以及与其配套的构建脚手架目录。不要把动态 layout 代码写进宿主 Web 项目源码。

## 工作流程

```mermaid
flowchart TD
    A[确认是否真的需要精细设计] --> B[优先推荐现有布局]
    B --> C{现有布局是否足够}
    C -->|足够| D[更新 solution 和目标 role 布局类型]
    C -->|不够| E[检查 solution_name 结构]
    E --> F[创建或更新 layout 目录]
    F --> G[创建或更新 sibling 构建目录]
    G --> H[校验依赖边界和入口导出]
    H --> I[运行类型检查或说明未验证原因]
    I --> J[向用户说明界面变化]
```

1. 先判断用户是否只是想“选一个合适界面”。如果是，推荐现有布局类型，并按“layout_type 继承关系”更新 `solution_name/solution.yaml` 与目标 `roles/<role_id>/role.yaml`，不要动 `layout/`。
2. 只有用户确认现有布局不够，才继续动态 layout 设计。
3. 用业务语言确认用户想要的界面：主要给谁用、要展示哪些信息、需要哪些操作入口。
4. 执行 `tree -L 3 solution_name` 查看当前 Solution 结构。
5. 如果还没有动态布局，创建 `solution_name/layout/`，并使用标准文件：
   - `package.json`
   - `index.ts`
   - `types.ts`
   - `SolutionLayout.tsx`
   - `README.md`（可选但建议）
6. 在 `solution_name/` 同级或 Solution 根目录旁创建 sibling 构建目录：`<solution-id>.blade-build/`。不要把构建脚手架放进 `layout/.blade/`。
7. 检查 `solution_name/solution.yaml` 与目标 `roles/<role_id>/role.yaml`，确保动态专属界面对应的实际运行角色为 `layout_type: custom`。自定义 layout 必须显式使用 `custom`，不要用 `default` 隐式触发。不要因为编辑界面而随意改 `id`、`name`、`version`、`roles`。
8. 按“入口规范”“依赖边界”“样式约定”检查所有 layout 文件。
9. 运行“生成后自检”。能运行时，执行 layout 的 `typecheck` 或项目提供的动态 layout 构建检查；不能运行时，明确告诉用户未验证原因。
10. 最后用业务语言说明界面变更，不向非技术用户解释 Vite、shim、bundle 等内部细节。

## 标准目录

动态 layout 的业务代码放在：

```text
solution_name/
├── solution.yaml
└── layout/
    ├── package.json
    ├── index.ts
    ├── types.ts
    └── SolutionLayout.tsx
```

## layout_type 继承关系

布局类型有两层：

- `solution_name/solution.yaml` 的 `layout_type` 是 Solution 默认布局。
- `solution_name/roles/<role_id>/role.yaml` 的 `layout_type` 是角色级覆盖；只要 role 写了该字段，就优先于 solution。
- 如果 role 不写 `layout_type`，该角色继承 `solution.yaml` 的布局。

因此，更新布局时必须同时检查目标角色：

1. 如果只是给整个 Solution 设默认布局，可以更新 `solution.yaml`，并删除目标 role 中不需要的 `layout_type` 覆盖，让它继承。
2. 如果目标 role 已经写了 `layout_type`，必须同步改该 role，否则旧值会覆盖 solution。
3. 如果创建或启用 `layout/` 动态专属界面，目标 role 必须明确写成 `layout_type: custom`，不能只改 `solution.yaml`。

使用动态 layout 时，`solution.yaml` 建议声明：

```yaml
layout_type: custom
```

目标角色也必须声明：

```yaml
layout_type: custom
```

构建脚手架使用 sibling 目录，示例：

```text
solution_name/
├── layout/
└── <solution-id>.blade-build/
    ├── vite.config.mjs
    ├── tsconfig.json
    └── shims/
```

`layout/` 只放业务界面和标准入口；构建配置、共享依赖 shim、临时产物不要放进业务代码目录。

## 标准入口

`layout/index.ts` 必须导出固定名称：

```ts
export { SolutionLayout } from "./SolutionLayout"
export { layoutManifest } from "./types"
export type { SolutionLayoutManifest, SolutionLayoutProps } from "./types"
```

宿主只读取 `SolutionLayout`，不要让宿主依赖内部组件名。

## 标准 Props

`layout/types.ts` 使用公开类型：

```ts
import type { SessionInfo, Solution } from "@blade-hq/agent-kit/react"

export type SolutionLayoutProps = {
  sessionId: string
  session: SessionInfo
  solution: Solution
}
```

第一版只使用这三个字段。需要聊天、会话、API 能力时，从 `@blade-hq/agent-kit/react` 使用公开组件、store、hook 或 API client。

## 聊天组件接入规范

动态 layout 中需要对话区时，优先直接使用 `@blade-hq/agent-kit/react` 暴露的 `ChatView`：

```tsx
import { ChatView } from "@blade-hq/agent-kit/react"
import type { SolutionLayoutProps } from "./types"

export function SolutionLayout({ sessionId }: SolutionLayoutProps) {
  return (
    <div className="flex min-h-0 h-full">
      <section className="flex min-w-0 flex-1 flex-col">
        <ChatView sessionId={sessionId} />
      </section>
      <section className="min-w-0 flex-1">
        {/* 业务工作区 */}
      </section>
    </div>
  )
}
```

`ChatView` 的必填参数是 `sessionId`，不是 `session` 或 `solution`。不要写成：

```tsx
<ChatView session={session} solution={solution} />
```

原因：`ChatView` 内部通过 `useChat(sessionId)` 发送消息，最终会发出 Socket.IO `chat:send`。后端 `chat:send` schema 要求 payload 必须包含 `session_id` 和 `message`：

```ts
{
  session_id: sessionId,
  message: msg,
  mode,
  model,
}
```

如果没有把 `sessionId` 传给 `ChatView`，浏览器会发出缺少 `session_id` 的消息，例如：

```text
42["chat:send",{"message":"你好","mode":"executing","model":"..."}]
```

服务端会在 schema 校验阶段返回 `system:error` / `invalid_payload` / `Field required`，界面表现为消息一直卡在发送中。

只有在必须自定义输入框或发送流程时，才使用低层能力，并且必须显式带上当前 `sessionId`：

```tsx
import { useChat } from "@blade-hq/agent-kit/react"
import type { SolutionLayoutProps } from "./types"

export function SolutionLayout({ sessionId }: SolutionLayoutProps) {
  const { send, isStreaming } = useChat(sessionId)

  return (
    <button
      type="button"
      disabled={isStreaming}
      onClick={() => send("开始分析", "executing")}
    >
      开始分析
    </button>
  )
}
```

不要在 layout 中直接 `getSocket().emit("chat:send", ...)`，除非正在实现 SDK 本身。业务 layout 应使用 `ChatView` 或 `useChat(sessionId)`，让 Agent Kit 负责消息格式、错误归属、流式状态和停止。

订阅与历史回拉由宿主页面在激活 session 时完成，动态 layout 宿主会调用 `setActiveSession(sessionId)`。业务 layout 组件不要自己发 `session:subscribe`，也不要自己拉历史列表；只要正确传入当前 `sessionId`。

## 生成后自检

每次创建或修改 `layout/` 后，AI 必须先做轻量自检，再向用户汇报。自检目标是尽早发现会导致页面无法发消息、无法构建或离线不可用的常见问题。

### 1. 对话发送自检

检查所有 layout 源码中 `ChatView` 是否传入 `sessionId`：

```bash
rg -n "<ChatView\\b" solution_name/layout
```

看到 `ChatView` 时必须确认写法是：

```tsx
<ChatView sessionId={sessionId} />
```

或等价地传入当前 props 中的会话 ID。以下写法必须修复：

```tsx
<ChatView session={session} solution={solution} />
<ChatView />
```

如果使用 `useChat`，必须传当前 `sessionId`：

```bash
rg -n "useChat\\(" solution_name/layout
```

允许：

```tsx
const { send } = useChat(sessionId)
```

禁止：

```tsx
const { send } = useChat()
const { send } = useChat(session.id) // 只有当 session.id 明确存在且等于当前 sessionId 时才可接受
```

检查是否手写了 Socket.IO 发送：

```bash
rg -n "chat:send|getSocket\\(\\)|\\.emit\\(" solution_name/layout
```

业务 layout 原则上不要直接 emit `chat:send`。如果确实必须手写，必须确认 payload 至少包含：

```ts
{
  session_id: sessionId,
  message,
}
```

发现下面这种缺少 `session_id` 的代码必须修复：

```ts
socket.emit("chat:send", { message, mode, model })
```

### 2. 入口与 Props 自检

检查标准入口：

```bash
sed -n '1,80p' solution_name/layout/index.ts
sed -n '1,120p' solution_name/layout/types.ts
```

必须满足：

- `index.ts` 导出 `SolutionLayout`、`layoutManifest` 和相关类型。
- `SolutionLayoutProps` 包含 `sessionId: string`、`session: SessionInfo`、`solution: Solution`。
- `SolutionLayout` 组件参数中没有丢掉 `sessionId`；如果组件内有对话区，必须能把 `sessionId` 传给 `ChatView` 或 `useChat(sessionId)`。

### 3. 依赖边界自检

检查是否引用宿主内部源码、构建脚手架或 workspace 依赖：

```bash
rg -n "web/apps/web/src|@/|\\.\\./.*blade-build|workspace:\\*" solution_name/layout
```

有结果时必须逐条判断并修复。layout 只能依赖 npm 包、已发布的 `@blade-hq/agent-kit` 和同目录相对路径。

检查 `package.json`：

```bash
sed -n '1,180p' solution_name/layout/package.json
```

必须确认：

- `@blade-hq/agent-kit` 使用 npm 版本号，例如 `^1.0.0`，不要用 `workspace:*`。
- `react` 和 `react-dom` 只在 `peerDependencies`，不要放进 `dependencies`。

### 4. 离线资源自检

检查外部 URL：

```bash
rg -n "https?://|//[^\\\"']+" solution_name/layout
```

默认禁止远程字体、CSS、脚本、地图瓦片和图片。调试 iframe 如果必须指向本地服务，应使用本机或内网地址，并在汇报中说明这是业务预览地址，不是外部 CDN 依赖。

### 5. 类型或构建自检

如果 `layout/package.json` 中的脚本可运行，优先执行：

```bash
cd solution_name/layout
pnpm run typecheck
```

如果没有 sibling 构建目录或依赖未安装，至少运行上面的静态自检命令，并在最终说明中明确“未运行 typecheck 的原因”。不要声称已经验证通过。

### 6. 自检结论格式

最终回复用户时，简短说明：

- 已检查对话发送：`ChatView sessionId` / `useChat(sessionId)` 是否正确。
- 已检查入口和依赖边界。
- 是否发现外部 URL，以及是否需要用户确认保留。
- 是否运行了 `typecheck`；如果没有，说明缺少什么条件。

## 标准 Manifest

`layout/types.ts` 还应定义：

```ts
export type SolutionLayoutManifest = {
  schema_version: 1
  name: string
  version: string
  entry: "index.ts"
  export: "SolutionLayout"
  agentKit: string
}

export const layoutManifest: SolutionLayoutManifest = {
  schema_version: 1,
  name: "业务界面",
  version: "0.1.0",
  entry: "index.ts",
  export: "SolutionLayout",
  agentKit: "^1.0.0",
}
```

`name` 用业务界面名称，不要写技术实现名。

## 依赖边界

layout 只能依赖：

- npm 包
- 已发布的 `@blade-hq/agent-kit`
- 同目录相对路径，例如 `./PreviewPanel`

禁止依赖：

- `web/apps/web/src/...`
- `@/...`
- `../components/...`
- `../<solution-id>.blade-build/...`
- 宿主项目的非公开源码路径
- CDN 资源

允许示例：

```ts
import { ChatView, apiFetch } from "@blade-hq/agent-kit/react"
import { RefreshCw } from "lucide-react"
```

## package.json 要求

`layout/package.json` 应使用 npm 版本号，不使用 `workspace:*`：

```json
{
  "name": "@blade-solutions/<solution-id>-layout",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "scripts": {
    "build": "vite build --config ../<solution-id>.blade-build/vite.config.mjs",
    "typecheck": "tsc -p ../<solution-id>.blade-build/tsconfig.json --noEmit"
  },
  "dependencies": {
    "@blade-hq/agent-kit": "^1.0.0"
  },
  "peerDependencies": {
    "react": "^19.0.0",
    "react-dom": "^19.0.0"
  },
  "devDependencies": {
    "@vitejs/plugin-react": "^4.3.4",
    "typescript": "^5.6.3",
    "vite": "^6.0.0"
  }
}
```

`react` 和 `react-dom` 只能放在 `peerDependencies`，不要打进 layout 产物。

## 样式与运行时约束

- 使用宿主 CSS 变量和工具类，例如 `bg-[hsl(var(--background))]`。
- 不引入远程字体、远程 CSS 或 CDN。
- 不引入远程地图瓦片、图片、脚本或样式 URL；离线环境下这些资源不可用。需要地图或图片时，使用本地资源、宿主已有预览能力，或把外部服务做成可配置的内网地址。
- 不修改全局 DOM。
- 不覆盖宿主路由。
- 不直接读取浏览器 cookie 或 token。
- 不假设自己拥有整个页面，只负责 `sol/:solutionId/sess/:sessionId` 的核心业务工作区。
- 崩溃时允许宿主 ErrorBoundary 接管，不要吞掉所有错误后白屏。

## 校验清单

提交前逐项检查：

- `solution_name/layout/index.ts` 导出 `SolutionLayout` 和 `layoutManifest`。
- `SolutionLayout` 接收 `sessionId`、`session`、`solution` 三个 props。
- 对话区使用 `<ChatView sessionId={sessionId} />`，或 `useChat(sessionId)`；没有手写缺少 `session_id` 的 `chat:send`。
- `layout/package.json` 没有 `workspace:*`。
- `react`、`react-dom` 没有写进 `dependencies`。
- layout 没有 import 宿主内部源码路径。
- 构建脚手架在 sibling 目录，不在 `layout/` 内。
- 用户能用业务语言理解界面用途和操作入口。

## 参考

完整标准见仓库文档：`docs/solution-layout-directory-standard.md`。
