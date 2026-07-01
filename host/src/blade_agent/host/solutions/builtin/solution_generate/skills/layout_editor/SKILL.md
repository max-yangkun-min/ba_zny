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
    C -->|足够| D[只更新 solution.yaml 布局类型]
    C -->|不够| E[检查 solution_name 结构]
    E --> F[创建或更新 layout 目录]
    F --> G[创建或更新 sibling 构建目录]
    G --> H[校验依赖边界和入口导出]
    H --> I[运行类型检查或说明未验证原因]
    I --> J[向用户说明界面变化]
```

1. 先判断用户是否只是想“选一个合适界面”。如果是，推荐现有布局类型，只修改 `solution_name/solution.yaml`，不要动 `layout/`。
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
7. 检查 `solution_name/solution.yaml`，确保 `layout_type: custom`。自定义 layout 必须显式使用 `custom`，不要用 `default` 隐式触发。不要因为编辑界面而随意改 `id`、`name`、`version`、`roles`。
8. 按“入口规范”“依赖边界”“样式约定”检查所有 layout 文件。
9. 能运行时，执行 layout 的 `typecheck` 或项目提供的动态 layout 构建检查；不能运行时，明确告诉用户未验证原因。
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

使用动态 layout 时，`solution.yaml` 必须声明：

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
- 不修改全局 DOM。
- 不覆盖宿主路由。
- 不直接读取浏览器 cookie 或 token。
- 不假设自己拥有整个页面，只负责 `sol/:solutionId/sess/:sessionId` 的核心业务工作区。
- 崩溃时允许宿主 ErrorBoundary 接管，不要吞掉所有错误后白屏。

## 校验清单

提交前逐项检查：

- `solution_name/layout/index.ts` 导出 `SolutionLayout` 和 `layoutManifest`。
- `SolutionLayout` 接收 `sessionId`、`session`、`solution` 三个 props。
- `layout/package.json` 没有 `workspace:*`。
- `react`、`react-dom` 没有写进 `dependencies`。
- layout 没有 import 宿主内部源码路径。
- 构建脚手架在 sibling 目录，不在 `layout/` 内。
- 用户能用业务语言理解界面用途和操作入口。

## 参考

完整标准见仓库文档：`docs/solution-layout-directory-standard.md`。
