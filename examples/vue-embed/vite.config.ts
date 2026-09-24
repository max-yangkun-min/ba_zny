import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vite"

export default defineConfig({
  server: {
    // 示例项目常通过局域网主机名访问（如 http://ly-dev:5930）
    allowedHosts: true,
  },
  resolve: {
    // agent-vue 以源码链接进来，它自己的 node_modules 里也有一份 vue；
    // 必须和本项目共用同一份运行时，否则组件跨两份 Vue 渲染会出错
    dedupe: ["vue"],
  },
  plugins: [vue()],
})
