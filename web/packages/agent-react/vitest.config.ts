import { defineConfig } from "vitest/config"
import { fileURLToPath } from "node:url"

export default defineConfig({
  // @blade-hq/ui 以源码引入，它和它依赖的 Radix 默认从 packages/ui 解析 React；React 18 兼容测试
  // 只给本包换了 React，不去重就会混用两份。UI 的 Radix/lucide 也要选本包的 peer 实例：
  // 外置依赖中的 CJS require 不经过 Vite 的 React 去重，会直接读到 UI 那份 React 19。
  // Radix 与它用的 floating-ui 仍须内联，确保它们的 ESM 引用走同一 React。
  resolve: { dedupe: ["react", "react-dom", "radix-ui", "lucide-react"] },
  // PA host fixtures live beside web/ rather than inside its workspace root.
  server: { fs: { allow: [fileURLToPath(new URL("../../..", import.meta.url))] } },
  test: {
    server: { deps: { inline: [/radix-ui/, /@radix-ui\//, /@floating-ui\//, /@tanstack\//] } },
    environment: "jsdom",
    globals: true,
    setupFiles: ["tests/setup.ts"],
    include: ["tests/**/*.test.{ts,tsx}"],
  },
})
