import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vite"

export default defineConfig({
  server: {
    // 示例项目常通过局域网主机名访问（如 http://ly-dev:5930）
    allowedHosts: true,
  },
  plugins: [
    vue({
      template: {
        compilerOptions: {
          // blade-chat 是浏览器自定义元素，不是 Vue 组件
          isCustomElement: (tag) => tag === "blade-chat",
        },
      },
    }),
  ],
})
