// 每个发布入口的运行时导出，必须覆盖它自己的 `.d.ts` 声明的全部值导出。
//
// 事故背景（#4471）：`src/internal.ts` 里写的是 `export * from "./chat"`，目录形式的
// 再导出在 tsup/esbuild 下**不会展开**——产物只剩 internal.ts 自己写的显式导出
// （44 个）+ `./index` 的再导出，`chat/index.ts` 声明的 200 个全丢，包括
// `ChatEnvironmentProvider`、`useComposerBridge`、`notifyChat`。而 `.d.ts` 由 tsc 生成、
// `export *` 会正常展开，于是类型检查全过、接入方打包和运行时才炸。
//
// 这不是 internal 一个入口的问题：`tsup.config.ts` 里 6 个入口走的是同一条打包路径，
// 任何入口写成目录再导出都会同样丢导出。所以逐个入口检查，而不是给 internal 单开后门。
//
// 判定：`getExportsOfModule` 给出入口声明的全部名字（`export *` 已展开，与再导出写法无关），
// 逐个核对是否出现在该入口产物的运行时导出里。
//
// 类型与值的区分用 `SymbolFlags.Value`：实测 `index` 16 / `internal` 269 /
// `rich-input` 109，与三个入口产物的运行时导出数完全一致，说明这个口径可靠。
//
// 已知局限：`export type * from "./m"` 透出的符号带 Value 位（符号层看不出它是
// type-only），那种写法会让本门禁对该入口误报。仓库目前没有任何入口这么写；
// 真要引入时需要同时调整这里，而不是靠在名单里堆名字。
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, relative, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import ts from "typescript"

const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)))
const distDir = join(pkgDir, "dist")
const srcDir = join(pkgDir, "src")
const relativePath = relative

/**
 * 从 tsup 配置读入口，而不是在脚本里再抄一份。
 *
 * 抄一份的话，以后往 `tsup.config.ts` 加新入口时这里不会跟着变，新入口可以带着
 * 同样的声明/运行时不一致悄悄发出去——正是这次事故「改一个入口漏了另一个」的同一个形状。
 */
async function buildEntries() {
  const configPath = join(pkgDir, "tsup.config.ts")
  const loaded = await import(pathToFileURL(configPath).href)
  const config = loaded.default
  const entry = config?.entry
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`无法从 ${configPath} 读取 entry 映射`)
  }
  // key 是输出名，value 是源码路径。两者不总是同名（`{ public: "src/internal.ts" }`），
  // 而 tsc 是按**源码路径**在 rootDir/outDir 之间映射来决定 d.ts 落在哪里的，
  // 所以两边都要留着。
  return Object.entries(entry).map(([name, source]) => ({ name, source }))
}

/** 取产物 `<entry>.js` 末尾 `export { ... }` 里的运行时导出名。 */
function runtimeExports(jsPath) {
  const source = readFileSync(jsPath, "utf8")
  const start = source.lastIndexOf("export {")
  if (start === -1) return new Set()
  const names = new Set()
  for (const entry of source.slice(start).replace(/^export \{/, "").split("}")[0].split(",")) {
    const parts = entry.trim().split(/\s+as\s+/)
    const name = parts[parts.length - 1]?.trim()
    if (name) names.add(name)
  }
  return names
}

/** 入口 `.d.ts` 对外声明的值导出名（`export *` 已由编译器展开，纯类型已排除）。 */
function declaredExports(dtsPath) {
  const program = ts.createProgram([dtsPath], {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
  })
  const checker = program.getTypeChecker()
  const source = program.getSourceFile(dtsPath)
  if (!source) throw new Error(`无法读取 ${dtsPath}`)
  const moduleSymbol = checker.getSymbolAtLocation(source)
  if (!moduleSymbol) throw new Error(`${dtsPath} 不是一个模块`)
  const names = new Set()
  for (const symbol of checker.getExportsOfModule(moduleSymbol)) {
    // 别名（`export { a as b }`）要解到真实符号才看得到 Value 位。
    const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
    if (!(target.flags & ts.SymbolFlags.Value)) continue
    names.add(symbol.getName())
  }
  return names
}

/**
 * 定位入口的 d.ts。`build:dts` 用 tsconfig.build.json 的 `rootDir: src` → `outDir: dist`，
 * 所以 .d.ts 的位置由**源码路径**决定，与 tsup 的输出 key 无关：
 *
 *   src/index.ts           → dist/index.d.ts
 *   src/rich-input/index.ts → dist/rich-input/index.d.ts
 *
 * 因此从 entry 的 value 推导；同时把按输出名猜的两个位置作为兜底，便于配置变化时
 * 仍能定位到，而不是直接判成「缺产物」。
 */
function resolveDts({ name, source }) {
  const candidates = []
  const sourcePath = resolve(pkgDir, source)
  if (sourcePath.startsWith(srcDir)) {
    const relative = relativePath(srcDir, sourcePath).replace(/\.tsx?$/, ".d.ts")
    candidates.push(join(distDir, relative))
  }
  candidates.push(join(distDir, `${name}.d.ts`), join(distDir, name, "index.d.ts"))
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

const problems = []
const entries = await buildEntries()

for (const entry of entries) {
  const jsPath = join(distDir, `${entry.name}.js`)
  const dtsPath = resolveDts(entry)

  if (!existsSync(jsPath)) {
    problems.push(`${entry.name}: 缺少产物 ${jsPath}`)
    continue
  }
  if (!dtsPath) {
    problems.push(`${entry.name}: 找不到对应的类型产物（源码 ${entry.source}）`)
    continue
  }

  const declared = declaredExports(dtsPath)
  const produced = runtimeExports(jsPath)
  const missing = [...declared].filter((name) => !produced.has(name))

  if (missing.length > 0) {
    const listed = missing.slice(0, 10).map((name) => `    - ${name}`).join("\n")
    const more = missing.length > 10 ? `\n    … 共 ${missing.length} 个` : ""
    problems.push(
      `${entry.name}: ${missing.length} 个声明导出不在产物里（tsup/esbuild 不展开目录形式的再导出）\n${listed}${more}`,
    )
  }
}

if (problems.length > 0) {
  console.error("[agent-react] 入口的声明导出与运行时产物不一致：")
  for (const problem of problems) console.error(`  ${problem}`)
  process.exit(1)
}

console.log(
  `[agent-react] ${entries.length} 个入口（${entries.map(({ name }) => name).join(", ")}）导出一致性通过`,
)
