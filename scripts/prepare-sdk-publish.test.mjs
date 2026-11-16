import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"

const toolingRoot = join(dirname(fileURLToPath(import.meta.url)), "..")
const prepare = join(toolingRoot, "scripts/prepare-sdk-publish.mjs")
const version = "1.1.1"

function fixture(t, modern) {
  const source = mkdtempSync(join(tmpdir(), "sdk-source-revision-"))
  t.after(() => rmSync(source, { recursive: true, force: true }))
  for (const name of ["agent-client", "agent-react"]) {
    const pkg = join(source, "web/packages", name)
    mkdirSync(join(pkg, "dist"), { recursive: true })
    writeFileSync(join(pkg, "README.md"), "fixture\n")
    writeFileSync(join(pkg, "dist/index.js"), "export {};\n")
    writeFileSync(join(pkg, "dist/index.d.ts"), name === "agent-react"
      ? 'export type { PublicType } from "fixture-public-types";\n'
      : 'export interface PublicType { value: string }\n')
    writeFileSync(join(pkg, "package.json"), JSON.stringify({
      name: `@blade-hq/${name}`, type: "module", version,
      publishConfig: { exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } } },
      dependencies: name === "agent-react"
        ? { "@blade-hq/agent-client": "workspace:*", "fixture-public-types": "1.0.0" } : {},
      devDependencies: name === "agent-react" ? { "@blade-hq/ui": "workspace:*" } : {},
    }))
    if (modern) {
      mkdirSync(join(pkg, "node_modules"), { recursive: true })
      symlinkSync(realpathSync(join(toolingRoot, "web/packages/agent-react/node_modules/typescript")), join(pkg, "node_modules/typescript"), process.platform === "win32" ? "junction" : "dir")
    }
  }
  if (modern) {
    mkdirSync(join(source, "scripts"), { recursive: true })
    writeFileSync(join(source, "scripts/check-sdk-pack.mjs"), "// source-owned packed-consumer gate\n")
    const dependency = join(source, "web/packages/agent-react/node_modules/fixture-public-types")
    mkdirSync(dependency)
    writeFileSync(join(dependency, "package.json"), JSON.stringify({ name: "fixture-public-types", version: "1.0.0", types: "index.d.ts" }))
    writeFileSync(join(dependency, "index.d.ts"), "export interface PublicType { value: string }\n")
  }
  return source
}

function run(source) {
  return spawnSync(process.execPath, [prepare], {
    cwd: source, encoding: "utf8",
    env: { ...process.env, BLADE_SOURCE_ROOT: source, PACKAGE_VERSION: version },
  })
}

function manifest(source) {
  return JSON.parse(readFileSync(join(source, "web/packages/agent-react/publish/package.json"), "utf8"))
}

test("modern release tooling preserves historical source stripping without source gate", (t) => {
  const source = fixture(t, false)
  const declaration = 'export { Collapsible } from "@blade-hq/ui/components/collapsible";\n'
  writeFileSync(join(source, "web/packages/agent-react/dist/index.d.ts"), declaration)
  assert.ok(existsSync(join(toolingRoot, "scripts/check-sdk-pack.mjs")))
  const result = run(source)
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /legacy SDK.*declaration-validation-not-supported/)
  assert.deepEqual(manifest(source).dependencies, { "@blade-hq/agent-client": version })
  assert.deepEqual(manifest(source).bundledDependencies, [])
  assert.equal(readFileSync(join(source, "web/packages/agent-react/publish/dist/index.d.ts"), "utf8"), declaration)
  assert.equal(existsSync(join(source, "web/packages/agent-react/publish/node_modules/@blade-hq/ui")), false)
})

test("source-owned packed gate retains declared types and rejects undeclared type mutation", (t) => {
  const source = fixture(t, true)
  const valid = run(source)
  assert.equal(valid.status, 0, valid.stderr)
  assert.doesNotMatch(valid.stderr, /legacy SDK/)
  assert.equal(manifest(source).dependencies["fixture-public-types"], "1.0.0")
  assert.deepEqual(manifest(source).bundledDependencies, ["fixture-public-types"])
  writeFileSync(join(source, "web/packages/agent-react/dist/index.d.ts"), 'export type { Missing } from "@blade-hq/ui/components/collapsible";\n')
  const mutated = run(source)
  assert.notEqual(mutated.status, 0)
  assert.match(mutated.stderr, /发布声明直接引用未声明依赖 @blade-hq\/ui/)
})

test('environment packages keep independent versions and one explicit core dependency', t => {
  const source = fixture(t, false)
  for (const name of ['agent-context', 'agent-context-react']) {
    const dir = join(source, 'web/packages', name)
    mkdirSync(join(dir, 'dist'), { recursive: true })
    writeFileSync(join(dir, 'README.md'), 'fixture\n')
    writeFileSync(join(dir, 'dist/index.js'), 'export {};\n')
    writeFileSync(join(dir, 'package.json'), JSON.stringify({
      name: `@blade-hq/${name}`, version: '0.1.0', type: 'module',
      publishConfig: {exports: {'.': {import: './dist/index.js'}}},
      dependencies: name === 'agent-context-react' ? {'@blade-hq/agent-context':'workspace:*'} : {},
      peerDependencies: name === 'agent-context-react' ? {react:'^18 || ^19'} : {},
    }))
  }
  const result = run(source)
  assert.equal(result.status, 0, result.stderr)
  const core = JSON.parse(readFileSync(join(source, 'web/packages/agent-context/publish/package.json'), 'utf8'))
  const react = JSON.parse(readFileSync(join(source, 'web/packages/agent-context-react/publish/package.json'), 'utf8'))
  assert.equal(core.version, '0.1.0')
  assert.deepEqual(core.dependencies, {})
  assert.equal(react.version, '0.1.0')
  assert.deepEqual(react.dependencies, {'@blade-hq/agent-context':'0.1.0'})
  assert.deepEqual(react.bundledDependencies, [])
})


test("offline dependency graph includes required nested peers and preserves public peers", (t) => {
  const source = fixture(t, true)
  const reactDir = join(source, "web/packages/agent-react")
  const rootManifest = JSON.parse(readFileSync(join(reactDir, "package.json"), "utf8"))
  rootManifest.peerDependencies = { react: "^18 || ^19" }
  writeFileSync(join(reactDir, "package.json"), JSON.stringify(rootManifest))
  const publicTypes = join(reactDir, "node_modules/fixture-public-types")
  writeFileSync(join(publicTypes, "package.json"), JSON.stringify({
    name: "fixture-public-types", version: "1.0.0", types: "index.d.ts",
    peerDependencies: { "fixture-peer-types": "1.0.0", react: "^18 || ^19", "fixture-optional": "1.0.0" },
    peerDependenciesMeta: { "fixture-optional": { optional: true } },
  }))
  writeFileSync(join(publicTypes, "index.d.ts"), 'import type { Nested } from "fixture-peer-types"; export interface PublicType { nested: Nested }\n')
  const peerTypes = join(reactDir, "node_modules/fixture-peer-types")
  mkdirSync(peerTypes)
  writeFileSync(join(peerTypes, "package.json"), JSON.stringify({ name: "fixture-peer-types", version: "1.0.0", types: "index.d.ts" }))
  writeFileSync(join(peerTypes, "index.d.ts"), "export interface Nested { value: string }\n")
  const result = run(source)
  assert.equal(result.status, 0, result.stderr)
  const packed = manifest(source)
  assert.deepEqual(packed.bundledDependencies, ["fixture-peer-types", "fixture-public-types"])
  assert.equal(packed.dependencies["fixture-peer-types"], "1.0.0")
  assert.deepEqual(packed.peerDependencies, { react: "^18 || ^19" })
  assert.equal(packed.dependencies.react, undefined)
  assert.equal(packed.dependencies["fixture-optional"], undefined)
  assert.ok(existsSync(join(reactDir, "publish/node_modules/fixture-peer-types/index.d.ts")))
})
