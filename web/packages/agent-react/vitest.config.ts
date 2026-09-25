import { defineConfig } from "vitest/config"

export default defineConfig({
  // @blade-hq/ui 以源码引入，它和它依赖的 Radix 默认从 packages/ui 解析 React；React 18 兼容测试
  // 只给本包换了 React，不去重就会混用两份。Radix 与它用的 floating-ui 要内联进 vite 处理，去重才对它们生效。
  resolve: { dedupe: ["react", "react-dom"] },
  test: {
    server: { deps: { inline: [/radix-ui/, /@radix-ui\//, /@floating-ui\//] } },
    environment: "jsdom",
    globals: true,
    setupFiles: ["tests/setup.ts"],
    include: ["tests/**/*.test.{ts,tsx}"],
  },
})
