// 公共面报告：用 TypeScript 编译器枚举包入口的全部公开声明（含类成员签名），
// 生成 public-api.md。CI 用 --check 校验报告与源码一致 + 每个声明在 README 有锚点。
//
// 用法：
//   node scripts/public-api-report.mjs packages/agent-client          # 生成/更新报告
//   node scripts/public-api-report.mjs packages/agent-client --check  # CI 校验
import { readFileSync, writeFileSync, existsSync } from "node:fs"
import { createRequire } from "node:module"
import { join, resolve } from "node:path"

const require = createRequire(import.meta.url)

const pkgDir = resolve(process.argv[2] ?? "")
const checkMode = process.argv.includes("--check")
if (!pkgDir || !existsSync(join(pkgDir, "package.json"))) {
  console.error("用法：node scripts/public-api-report.mjs <包目录> [--check]")
  process.exit(2)
}

// 注意用 typescript 5（JS 实现，有编译器 API）；typescript-native 是 Go 移植，无 JS API
const ts = require(
  require.resolve("typescript", { paths: [pkgDir] }),
)

const entry = join(pkgDir, "src", "index.ts")
const configPath = join(pkgDir, "tsconfig.json")
const config = ts.getParsedCommandLineOfConfigFile(configPath, {}, {
  ...ts.sys,
  onUnRecoverableConfigFileDiagnostic: (d) => {
    throw new Error(ts.flattenDiagnosticMessageText(d.messageText, "\n"))
  },
})
const program = ts.createProgram({ rootNames: [entry], options: config.options })
const checker = program.getTypeChecker()
const source = program.getSourceFile(entry)
if (!source) {
  console.error(`入口不存在：${entry}`)
  process.exit(2)
}

const moduleSymbol = checker.getSymbolAtLocation(source)
const exports = checker.getExportsOfModule(moduleSymbol)

const lines = []
/** 声明源不在本包 src 下的 re-export（如 agent-react re-export agent-client）：
 * README 覆盖率检查放宽为「上游包的 README 覆盖即可」。 */
const reexported = new Map() // name -> 上游包目录
for (const symbol of [...exports].sort((a, b) => a.name.localeCompare(b.name))) {
  const target = symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
  const decl = target.declarations?.[0]
  if (!decl) continue
  const declFile = decl.getSourceFile().fileName
  if (!declFile.startsWith(join(pkgDir, "src"))) {
    const upstream = declFile.match(/(.*\/packages\/[^/]+)\//)?.[1]
    if (upstream && upstream !== pkgDir) reexported.set(symbol.name, upstream)
  }

  const kind =
    target.flags & ts.SymbolFlags.Class ? "class"
    : target.flags & ts.SymbolFlags.Interface ? "interface"
    : target.flags & ts.SymbolFlags.TypeAlias ? "type"
    : target.flags & ts.SymbolFlags.Enum ? "enum"
    : target.flags & ts.SymbolFlags.Function ? "function"
    : "const"

  lines.push(`## \`${symbol.name}\` (${kind})`)
  lines.push("")

  if (kind === "class" || kind === "interface") {
    // 展开成员签名：公共面校验必须细到实例方法/属性，
    // 否则"新增一个方法但没写文档"拦不住
    const type = checker.getDeclaredTypeOfSymbol(target)
    const members = checker
      .getPropertiesOfType(type)
      .filter((m) => {
        const memberDecl = m.declarations?.[0]
        if (!memberDecl) return false
        const modifiers = ts.getCombinedModifierFlags(memberDecl)
        return !(modifiers & ts.ModifierFlags.Private) && !m.name.startsWith("_")
      })
      .sort((a, b) => a.name.localeCompare(b.name))
    lines.push("```ts")
    for (const member of members) {
      const memberDecl = member.declarations[0]
      const memberType = checker.getTypeOfSymbolAtLocation(member, decl)
      // Global fetch overloads vary with unrelated test dependencies. Preserve
      // this standard type query; SDK-owned queries still expand their signatures.
      const declaredFetch =
        (ts.isPropertySignature(memberDecl) || ts.isPropertyDeclaration(memberDecl)) &&
        memberDecl.type && ts.isTypeQueryNode(memberDecl.type) &&
        memberDecl.type.exprName.getText() === "fetch"
      const sig = declaredFetch
        ? `${memberDecl.type.getText()}${memberDecl.questionToken ? " | undefined" : ""}`
        : checker.typeToString(memberType, decl, ts.TypeFormatFlags.NoTruncation)
      lines.push(`${member.name}: ${sig}`)
    }
    lines.push("```")
  } else if (kind === "type" || kind === "enum") {
    lines.push("```ts")
    lines.push(decl.getText().split("\n").slice(0, 40).join("\n"))
    lines.push("```")
  } else {
    const type = checker.getTypeOfSymbolAtLocation(target, decl)
    lines.push("```ts")
    lines.push(`${symbol.name}: ${checker.typeToString(type, decl, ts.TypeFormatFlags.NoTruncation)}`)
    lines.push("```")
  }
  lines.push("")
}

// typeToString 会带绝对路径的 import("...") 前缀，跨机器不可复现，统一剥掉
const cleaned = lines.map((line) => line.replace(/import\("[^"]+"\)\./g, ""))
lines.length = 0
lines.push(...cleaned)

const pkgName = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).name
const report = `# ${pkgName} 公共 API 报告

> 本文件由 \`scripts/public-api-report.mjs\` 生成，请勿手改。
> 公共面变更时重新生成本报告，并同步更新 README 对应章节——CI 会校验两者。

共 ${lines.filter((l) => l.startsWith("## ")).length} 个公开声明。

${lines.join("\n")}
`

const reportPath = join(pkgDir, "public-api.md")

if (checkMode) {
  const current = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : ""
  if (current !== report) {
    console.error(`✘ ${pkgName} 公共面与 public-api.md 不一致。`)
    console.error("  请运行 node scripts/public-api-report.mjs 更新报告并确认 README 已同步。")
    process.exit(1)
  }
  // README 覆盖率：每个公开声明的名字必须出现在 README 中
  const readmePath = join(pkgDir, "README.md")
  const readme = existsSync(readmePath) ? readFileSync(readmePath, "utf8") : ""
  const readmeCache = new Map()
  const readmeOf = (dir) => {
    if (!readmeCache.has(dir)) {
      const p = join(dir, "README.md")
      readmeCache.set(dir, existsSync(p) ? readFileSync(p, "utf8") : "")
    }
    return readmeCache.get(dir)
  }
  const missing = lines
    .filter((l) => l.startsWith("## `"))
    .map((l) => l.slice(4, l.indexOf("`", 4)))
    .filter((name) => {
      const upstream = reexported.get(name)
      if (upstream) return !readmeOf(upstream).includes(name) && !readme.includes(name)
      return !readme.includes(name)
    })
  if (missing.length > 0) {
    console.error(`✘ ${pkgName} 以下公开声明未出现在 README.md：${missing.join(", ")}`)
    process.exit(1)
  }
  // exports map 校验：每个公开子路径都必须是有意的（在 README 中出现），
  // 防止内部子路径悄悄成为公共面
  const exportsMap = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")).exports ?? {}
  const undocumentedPaths = Object.keys(exportsMap).filter(
    (key) => key !== "." && !readme.includes(key.replace("./", "")),
  )
  if (undocumentedPaths.length > 0) {
    console.error(`✘ ${pkgName} exports map 存在未在 README 记载的子路径：${undocumentedPaths.join(", ")}`)
    process.exit(1)
  }
  console.log(`✔ ${pkgName} 公共面校验通过`)
} else {
  writeFileSync(reportPath, report)
  console.log(`已生成 ${reportPath}`)
}
