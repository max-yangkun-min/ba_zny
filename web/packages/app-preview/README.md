# @blade-hq/app-preview

为 React + Vite 开发页面接入 Blade Agent 的组件选择能力。

```ts
// vite.config.ts
import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import { bladeAppPreview } from "@blade-hq/app-preview/vite"

export default defineConfig({
  plugins: [react(), bladeAppPreview()],
})
```

如果 Vite 根目录是 Workspace 的子目录，传入相对 Vite 根目录的位置，例如
`bladeAppPreview({ workspaceRoot: ".." })`。该路径只会编译进本地开发运行时，不会跨窗口发送。

插件不会代理页面请求，也不会上传 DOM、文本、样式或截图。选择结果只包含组件名、工作区相对源码位置、selector 和几何信息。
