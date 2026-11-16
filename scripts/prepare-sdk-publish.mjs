#!/usr/bin/env node
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { builtinModules, createRequire } from "node:module"

const toolingRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const repoRoot = process.env.BLADE_SOURCE_ROOT || toolingRoot
const strictDeclarations = existsSync(join(repoRoot, "scripts", "check-sdk-pack.mjs"))
if (!strictDeclarations) {
  console.warn("[legacy SDK] declaration-validation-not-supported: source has no packed checker; preserving historical dependency stripping/packing")
}
const version = process.env.PACKAGE_VERSION

if (!version) {
  console.error("PACKAGE_VERSION is required")
  process.exit(1)
}

if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error(`PACKAGE_VERSION 必须是合法 semver，当前为 ${version}`)
}

function findPackageRoot(entry, expectedName) {
  let current = dirname(entry)
  while (current !== dirname(current)) {
    const manifest = join(current, "package.json")
    if (existsSync(manifest)) {
      const pkg = JSON.parse(readFileSync(manifest, "utf8"))
      if (pkg.name === expectedName) return current
    }
    current = dirname(current)
  }
  throw new Error(`无法定位离线依赖 ${expectedName} 的 package.json`)
}

function collectDependencyTree(source, collected = new Map(), externalPeers = new Set()) {
  const sourceRoot = realpathSync(source)
  const manifestPath = join(sourceRoot, "package.json")
  const pkg = JSON.parse(readFileSync(manifestPath, "utf8"))
  const existing = collected.get(pkg.name)
  if (existing) {
    if (existing.version !== pkg.version) {
      throw new Error(
        `离线依赖存在同名多版本，无法安全平铺：${pkg.name} ${existing.version} / ${pkg.version}`,
      )
    }
    return collected
  }
  collected.set(pkg.name, { sourceRoot, version: pkg.version })

  const requireFromPackage = createRequire(manifestPath)
  const childNames = new Set([
    ...Object.keys(pkg.dependencies ?? {}),
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {}).filter(
      (name) => !externalPeers.has(name) && !pkg.peerDependenciesMeta?.[name]?.optional,
    ),
  ])
  for (const childName of childNames) {
    const nodeModulesRoot = pkg.name.startsWith("@")
      ? dirname(dirname(sourceRoot))
      : dirname(sourceRoot)
    const linkedChild = join(nodeModulesRoot, ...childName.split("/"))
    let childRoot
    if (existsSync(linkedChild)) {
      childRoot = realpathSync(linkedChild)
    } else {
      let entry
      try {
        entry = requireFromPackage.resolve(childName)
      } catch (error) {
        if (childName in (pkg.optionalDependencies ?? {})) continue
        throw new Error(`无法解析 ${pkg.name} 的离线依赖 ${childName}`, { cause: error })
      }
      childRoot = findPackageRoot(entry, childName)
    }
    collectDependencyTree(childRoot, collected, externalPeers)
  }
  return collected
}
function declarationDependencies(pkgDir, pkg) {
  const requireFromPackage = createRequire(join(pkgDir, "package.json"))
  const ts = requireFromPackage("typescript")
  const roots = Object.values(pkg.publishConfig.exports)
    .map((entry) => typeof entry === "object" ? entry.types : undefined)
    .filter(Boolean).map((entry) => join(pkgDir, entry))
  const program = ts.createProgram(roots, {
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX, types: [], noEmit: true,
  })
  const dependencies = new Set()
  const distPrefix = join(pkgDir, "dist").replaceAll("\\", "/") + "/"
  for (const source of program.getSourceFiles()) {
    if (!source.fileName.replaceAll("\\", "/").startsWith(distPrefix)) continue
    for (const { fileName } of ts.preProcessFile(source.text, true, true).importedFiles) {
      if (fileName.startsWith(".") || fileName.startsWith("node:")) continue
      const name = fileName.split("/").slice(0, fileName.startsWith("@") ? 2 : 1).join("/")
      dependencies.add(name)
    }
  }
  return dependencies
}
const packageNames = ["agent-client", "agent-react"]
if (existsSync(join(repoRoot, "web", "packages", "agent-vue"))) {
  packageNames.push("agent-vue")
}
if (existsSync(join(repoRoot, "web", "packages", "app-preview"))) {
  packageNames.push("app-preview")
}

// Environment packages have their own release cadence; never stamp them with a BA image version.
const independentPackages = new Set(['agent-context', 'agent-context-react'])
for (const name of independentPackages) {
  if (existsSync(join(repoRoot, 'web', 'packages', name, 'package.json'))) packageNames.push(name)
}
function packageVersion(name) {
  return independentPackages.has(name)
    ? JSON.parse(readFileSync(join(repoRoot, 'web', 'packages', name, 'package.json'), 'utf8')).version
    : version
}

for (const pkgName of packageNames) {
  const pkgDir = join(repoRoot, "web", "packages", pkgName)
  const publishDir = join(pkgDir, "publish")
  const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"))

  rmSync(publishDir, { recursive: true, force: true })
  mkdirSync(publishDir, { recursive: true })
  cpSync(join(pkgDir, "dist"), join(publishDir, "dist"), { recursive: true })
  cpSync(join(pkgDir, "README.md"), join(publishDir, "README.md"))
  for (const notice of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    if (existsSync(join(pkgDir, notice))) cpSync(join(pkgDir, notice), join(publishDir, notice))
  }
  if (existsSync(join(pkgDir, "public-api.md"))) {
    cpSync(join(pkgDir, "public-api.md"), join(publishDir, "public-api.md"))
  }

  const buildBundledDependencies = new Set(
    pkgName === "agent-react"
      ? Object.keys(pkg.dependencies ?? {}).filter((name) => name !== "@blade-hq/agent-client")
      : pkgName === "app-preview"
        ? Object.keys(pkg.dependencies ?? {})
        : [],
  )
  const typeDependencies = strictDeclarations ? declarationDependencies(pkgDir, pkg) : new Set()
  for (const name of typeDependencies) {
    if (!(name in (pkg.dependencies ?? {})) && !(name in (pkg.peerDependencies ?? {})) && !builtinModules.includes(name)) {
      throw new Error(`${pkg.name} 的发布声明直接引用未声明依赖 ${name}`)
    }
  }
  const declaredDependencies = Object.fromEntries(
    Object.entries(pkg.dependencies ?? {})
      .filter(([name]) => !buildBundledDependencies.has(name) || typeDependencies.has(name))
      .map(([name, range]) => [name, range === "workspace:*" ? packageVersion(name.replace("@blade-hq/", "")) : range]),
  )
  // 离线 tgz 必须携带公网运行时依赖。agent-react 仍把 agent-client 保持为
  // 公共 Blade 包之间的显式依赖，避免页面里出现重复的会话或 registry 类型。
  const bundleRoots = Object.keys(declaredDependencies).filter(
    (name) => !["@blade-hq/agent-client", "@blade-hq/agent-context"].includes(name),
  )
  const collectedDependencies = new Map()
  // Consumers provide the SDK's public peers. Required peers below bundled
  // packages still belong to the offline runtime/declaration graph.
  const externalPeers = new Set(Object.keys(pkg.peerDependencies ?? {}))
  for (const name of bundleRoots) {
    const source = join(pkgDir, "node_modules", ...name.split("/"))
    if (!existsSync(source)) {
      throw new Error(`无法打包离线依赖 ${name}：请先在 web 目录执行 pnpm install`)
    }
    collectDependencyTree(source, collectedDependencies, externalPeers)
  }
  for (const [name, { sourceRoot }] of collectedDependencies) {
    cpSync(sourceRoot, join(publishDir, "node_modules", ...name.split("/")), {
      recursive: true,
      dereference: true,
      filter: (path) => path === sourceRoot || !path.includes(`${sourceRoot}/node_modules/`),
    })
  }
  const bundledDependencies = [...collectedDependencies.keys()].sort()
  const dependencies = {
    ...declaredDependencies,
    ...Object.fromEntries(
      [...collectedDependencies].map(([name, value]) => [name, value.version]),
    ),
  }

  const packageJson = {
    name: pkg.name,
    version: packageVersion(pkgName),
    description: pkg.description,
    repository: pkg.repository,
    type: pkg.type,
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: pkg.publishConfig.exports,
    files: ["dist", "README.md", "public-api.md", "LICENSE", "THIRD_PARTY_NOTICES.md"],
    sideEffects: ["**/*.css"],
    publishConfig: { access: "public" },
    dependencies,
    bundledDependencies,
    peerDependencies: pkg.peerDependencies,
    peerDependenciesMeta: pkg.peerDependenciesMeta,
  }

  writeFileSync(join(publishDir, "package.json"), `${JSON.stringify(packageJson, null, 2)}\n`)
  console.log(`已生成 ${publishDir}`)
}
