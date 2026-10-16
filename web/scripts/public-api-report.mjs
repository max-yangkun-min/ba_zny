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
const reexported = new Map()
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
