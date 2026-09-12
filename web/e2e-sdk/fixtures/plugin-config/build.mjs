#!/usr/bin/env node
// 把 fixtures/plugin-config 打成单文件的最小 SDK 页面：一个 <script type="module">
// 里跑通 BladeClient + SessionPluginSelector，样式内联，不需要任何构建产物托管。
//
// 用法（在 web 目录下）：node e2e-sdk/fixtures/plugin-config/build.mjs <输出目录>
// 依赖 agent-react 的 build:embed 产物 src/style.full.css（手写兜底 + Tailwind 编译结果）。
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const outdir = resolve(process.argv[2] ?? join(here, "dist"))
// esbuild 属于 agent-react 的开发依赖；从那个包的位置解析，e2e-sdk 不必再多一份依赖。
const agentReact = resolve(join(here, "..", "..", "..", "packages", "agent-react"))
const require = createRequire(join(agentReact, "package.json"))
const { build } = require(require.resolve("esbuild", { paths: [agentReact] }))

// 必须用 style.full.css（手写兜底 + Tailwind 编译产物）；只引 style.css 会缺
// 组件用到的工具类，弹窗的遮罩与居中会整个丢掉。
const cssPath = join(agentReact, "src", "style.full.css")
if (!existsSync(cssPath)) {
  throw new Error("缺少 src/style.full.css，先跑 pnpm --filter @blade-hq/agent-react build:embed")
}
const css = readFileSync(cssPath, "utf8")

// 用 stdin + resolveDir 让 workspace 内的包能按 agent-react 的位置解析，
// 不必把入口文件临时拷进包里。
await build({
  stdin: {
    contents: readFileSync(join(here, "main.tsx"), "utf8"),
    resolveDir: agentReact,
    loader: "tsx",
    sourcefile: "plugin-config-page.tsx",
  },
  bundle: true,
  format: "esm",
  target: "es2020",
  minify: true,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  outfile: join(outdir, "plugin-e2e.js"),
})

const bundle = readFileSync(join(outdir, "plugin-e2e.js"), "utf8")
writeFileSync(
  join(outdir, "plugin-e2e.js"),
  `${bundle}\nconst style = document.createElement("style"); style.textContent = ${JSON.stringify(css)}; document.head.appendChild(style);\n`,
)
writeFileSync(join(outdir, "plugin-e2e.html"), readFileSync(join(here, "index.html"), "utf8"))
console.log(`built ${join(outdir, "plugin-e2e.html")}`)
