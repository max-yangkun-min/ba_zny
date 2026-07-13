import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, extname, join, relative, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const distDir = join(packageDir, "dist")

function declarationFiles(directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? declarationFiles(path) : path.endsWith(".d.ts") ? [path] : []
  })
}

function runtimeSpecifier(file, specifier) {
  if (!specifier.startsWith(".") || extname(specifier)) return specifier
  const target = resolve(dirname(file), specifier)
  if (existsSync(`${target}.d.ts`)) return `${specifier}.js`
  if (existsSync(join(target, "index.d.ts"))) return `${specifier}/index.js`
  throw new Error(
    `无法解析声明引用：${relative(packageDir, file)} -> ${specifier}`,
  )
}

for (const file of declarationFiles(distDir)) {
  const source = readFileSync(file, "utf8")
  const rewritten = source.replace(
    /(\bfrom\s+|\bimport\s*\(|\bimport\s+)(["'])([^"']+)\2/g,
    (_match, prefix, quote, specifier) =>
      `${prefix}${quote}${runtimeSpecifier(file, specifier)}${quote}`,
  )
  if (rewritten !== source) writeFileSync(file, rewritten)
}
