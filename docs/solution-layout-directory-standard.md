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

正式 Solution 必须发布到 Hub，并以完整 `org/name` 作为包坐标和
`solution.yaml.id`。BA 不再维护可被新会话读取的个人 Solution 目录。
本地开发或 SDK 临时上传的目录只会在创建会话时形成不可变会话快照，例如：

```text
<temporary-upload>/
  solution-name/
    solution.yaml
    layout/
      package.json
      index.ts
      types.ts
      README.md
      *.tsx
  solution-name.blade-build/
    vite.config.mjs
    tsconfig.json
    shims/
```

构建脚手架可以放在 Solution 根目录之外的同级目录，但该目录不是正式
Solution 来源，也不会被 BA 扫描或注册。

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

## 宿主运行时

宿主前端即使已经是生产构建后的 JS，浏览器里仍然有运行时对象。动态 layout 不能再打包一份自己的 React 或 agent-kit store，而应该复用宿主页面已经加载的运行时：

```ts
globalThis.__BLADE_LAYOUT_SHARED__ = {
  React,
  ReactJsxRuntime,
  AgentKitReact,
}
```

后端 build 会把 layout 源码中的共享依赖替换成 shim：

```text
react                       -> globalThis.__BLADE_LAYOUT_SHARED__.React
react/jsx-runtime           -> globalThis.__BLADE_LAYOUT_SHARED__.ReactJsxRuntime
@blade-hq/agent-kit/react   -> globalThis.__BLADE_LAYOUT_SHARED__.AgentKitReact
```

这样动态 layout 和宿主共用同一份 React、JSX runtime、Zustand store、API client 和 hooks。否则容易出现两个 React、两个 store，导致 Context、hooks 或状态同步异常。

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

默认编译产物目录：

```text
workspace/.solution-layout-builds/<solution-id>/<build-id>/
  src/
  dist/
    index.js
  build.json
```

可以通过环境变量覆盖：

```text
SOLUTION_LAYOUT_BUILD_ROOT=/path/to/build-root
```

第一版构建由后端执行 Vite library build。为了让动态模块和宿主页面共用同一份 React、JSX runtime 和 agent-kit store，后端会在临时构建目录生成共享依赖 shim：

```text
react                       -> globalThis.__BLADE_LAYOUT_SHARED__.React
react/jsx-runtime           -> globalThis.__BLADE_LAYOUT_SHARED__.ReactJsxRuntime
@blade-hq/agent-kit/react   -> globalThis.__BLADE_LAYOUT_SHARED__.AgentKitReact
```

前端宿主在动态 import 前负责初始化 `globalThis.__BLADE_LAYOUT_SHARED__`。layout 源码仍然按正常 npm 包方式 import，不需要感知 shim 的存在。

### builder 版本

builder 版本指后端动态 layout 构建器自身的构建规则版本，不是 npm 包版本，也不是 solution 版本。它应该参与 `build_id` 计算：

```text
build_id = hash(builder_version + layout 源码 + package 依赖声明 + ...)
```

当 Vite 配置、共享依赖 shim、输出格式、CSS/chunk 命名规则等构建规则发生变化时，应提升 builder 版本。这样即使 layout 源码没有变化，也会得到新的 `build_id`，避免复用旧规则生成的缓存产物。

### 缓存策略

第一版缓存命中条件：

- 同一个 `solution_id`
- 同一份 `layout/` 源码内容
- 同一份 `package.json` 依赖声明
- 同一个 builder 版本
- 已存在 `dist/index.js` 和 `build.json`

命中后直接返回 manifest，不再执行 `pnpm install` 和 `vite build`。

不同用户如果在同一个本机 workspace 下构建同一个个人 solution，并且源码和依赖声明完全一致，会得到相同的 `build_id`，落到同一个缓存目录。不同机器、不同 workspace 默认不共享缓存；后续如需跨机器复用，需要引入远端产物缓存。

`pnpm install` 的进一步优化建议是按依赖声明建立独立依赖缓存：

```text
workspace/.solution-layout-builds/.deps/<deps-hash>/node_modules
```

`deps-hash` 由 `package.json` 依赖声明、pnpm 版本、Node 版本和平台信息计算。layout build 时复用或软链对应 `node_modules`，避免每个 `build_id` 重新安装依赖。

### 版本兼容

`package.json` 版本写错会导致两类问题：

- 构建期失败：依赖版本不存在、网络不可用、包无法解析，`pnpm install` 失败。
- 运行期失败：依赖能安装，但 layout 使用的 API 与宿主共享运行时不兼容。

第一版必须遵守：

- `react` 和 `react-dom` 只允许放在 `peerDependencies`，不能打进 layout 产物。
- `@blade-hq/agent-kit` 必须使用 npm 版本号，不能使用 `workspace:*`。
- layout 声明的 `@blade-hq/agent-kit` 版本范围必须与宿主实际运行时版本兼容。
- 不兼容时宿主应该显示明确错误，例如“此场景需要更新系统版本”，而不是让页面白屏。

后续可以在 build manifest 中记录 layout 声明的 agent-kit range，并在前端动态 import 前做兼容性检查。

## UUV 示例

下面以临时目录中的 `solution-name/layout` 为例：

- `index.ts` 导出 `SolutionLayout`
- `types.ts` 定义标准 props 和 manifest
- `ChatPreviewLayout.tsx` 只依赖 npm 包和 `@blade-hq/agent-kit/react`
- `IframePreview.tsx` 是同目录本地组件
- `uuv.blade-build/` 隔离本地构建配置和共享依赖 shim
