# Solution Layout 目录开发标准

## 目标

`layout/` 目录用于承载 Solution 专属前端核心界面。Blade Web 宿主负责路由、登录态、会话加载、外层框架、错误兜底和动态加载；`layout/` 只负责 `sol/:solutionId/sess/:sessionId` 页面里的业务工作区。

第一版目标是让每个 `layout/` 可以作为独立 React module 编译。后续服务端可以在运行时现场 build，并由宿主页面动态 import。

## 目录结构

每个动态布局 Solution 应包含：

```text
solutions/
  <solution-id>/
    solution.yaml
    layout/
      package.json
      index.ts
      types.ts
      README.md
      *.tsx
  <solution-id>.blade-build/
    vite.config.mjs
    tsconfig.json
    shims/
```

对于系统用户的个人电脑目录，推荐 sibling 结构：

```text
workspace/users/system/智能体解决方案/
  uuv/
    solution.yaml
    layout/
      package.json
      index.ts
      types.ts
      README.md
      *.tsx
  uuv.blade-build/
    vite.config.mjs
    tsconfig.json
    shims/
```

如果是外部分发包，也可以把构建脚手架放在 Solution 根目录之外的同级目录。

## 业务目录结构

`layout/` 本身只放业务代码和标准入口：

```text
layout/
  package.json
  index.ts
  types.ts
  SolutionLayout.tsx
```

`<solution-id>.blade-build/` 放构建脚手架、类型检查配置、共享依赖 shim 等架构文件。业务组件不能 import `<solution-id>.blade-build/` 里的文件。

旧版允许 `layout/.blade/`，但新代码应使用 sibling 目录，让 `layout/` 本身保持干净。

## 标准入口

`layout/index.ts` 必须导出：

```ts
export { SolutionLayout } from "./SolutionLayout"
export { layoutManifest } from "./types"
export type { SolutionLayoutProps, SolutionLayoutManifest } from "./types"
```

宿主动态加载时只读取根入口：

```ts
const mod = await import(layoutEntryUrl)
const Component = mod.SolutionLayout
```

宿主不应了解目录内部组件名。

## 标准 Props

`types.ts` 中定义：

```ts
import type { SessionInfo, Solution } from "@blade-hq/agent-kit/react"

export type SolutionLayoutProps = {
  sessionId: string
  session: SessionInfo
  solution: Solution
}
```

第一版只传这三个字段。需要更多宿主能力时，后续通过 `runtime` 字段扩展；不能直接 import 宿主项目内部模块。

## 标准 Manifest

`types.ts` 中定义：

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
  name: "...",
  version: "0.1.0",
  entry: "index.ts",
  export: "SolutionLayout",
  agentKit: "^1.0.0",
}
```

宿主可以用 `layoutManifest` 做兼容性检查、调试展示和构建缓存 key 的一部分。

## 依赖边界

`layout/` 只能依赖：

- npm 包
- 已发布的 `@blade-hq/agent-kit`
- 同目录相对路径，例如 `./IframePreview`

禁止依赖：

- `web/apps/web/src/...`
- `@/...`
- `../components/...`
- `../<solution-id>.blade-build/...`
- 宿主项目的非公开源码路径
- CDN 资源

允许示例：

```ts
import { ChatView, useSessionStore } from "@blade-hq/agent-kit/react"
import { PanelGroup } from "react-resizable-panels"
import { RefreshCw } from "lucide-react"
```

## package.json 标准

推荐格式：

```json
{
  "name": "@blade-solutions/<solution-id>-layout",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.cjs",
  "module": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "import": "./dist/index.js",
      "require": "./dist/index.cjs"
    }
  },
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

`@blade-hq/agent-kit` 应使用 npm 版本号，不使用 `workspace:*`。这样 layout 包可以脱离 monorepo 编译。

## 样式约定

第一版允许 layout 使用宿主已经提供的 CSS 变量和工具类：

```tsx
className="bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
```

layout 不应引入远程字体、远程 CSS 或 CDN。需要专属 CSS 时，放在同目录并从 `index.ts` 或组件内显式 import，后续由 build 服务打包。

## 运行时约束

layout 组件应该满足：

- 不修改全局 DOM。
- 不覆盖宿主路由。
- 不直接读取浏览器 cookie/token。
- 不假设自己拥有整个页面，只负责核心内容区。
- 崩溃时允许被宿主 ErrorBoundary 捕获。

可以通过 `@blade-hq/agent-kit/react` 使用会话 store、`ChatView`、API client 等公开能力。

## 构建约束

现场 build 服务应该以 `layout/package.json` 为边界：

1. 读取 `index.ts`。
2. 安装或复用白名单依赖。
3. 执行 build。
4. 输出不可变 hash 产物。
5. 前端按产物 URL 动态 import。

构建缓存 key 至少包含：

- `layout/**/*` 文件内容 hash
- `package.json`
- `layoutManifest`
- builder 版本
- `@blade-hq/agent-kit` 版本

第一版构建由后端执行 Vite library build。为了让动态模块和宿主页面共用同一份 React、JSX runtime 和 agent-kit store，后端会在临时构建目录生成共享依赖 shim：

```text
react                       -> globalThis.__BLADE_LAYOUT_SHARED__.React
react/jsx-runtime           -> globalThis.__BLADE_LAYOUT_SHARED__.ReactJsxRuntime
@blade-hq/agent-kit/react   -> globalThis.__BLADE_LAYOUT_SHARED__.AgentKitReact
```

前端宿主在动态 import 前负责初始化 `globalThis.__BLADE_LAYOUT_SHARED__`。layout 源码仍然按正常 npm 包方式 import，不需要感知 shim 的存在。

## UUV 示例

`workspace/users/system/智能体解决方案/uuv/layout` 是当前标准的第一版示例：

- `index.ts` 导出 `SolutionLayout`
- `types.ts` 定义标准 props 和 manifest
- `ChatPreviewLayout.tsx` 只依赖 npm 包和 `@blade-hq/agent-kit/react`
- `IframePreview.tsx` 是同目录本地组件
- `uuv.blade-build/` 隔离本地构建配置和共享依赖 shim
