#!/usr/bin/env node
// Validate the actual examples/release tarballs, outside the workspace. Internal
// imports are first-party smoke coverage, not additions to the public API report.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..")
const require = createRequire(join(root, "web/packages/agent-react/package.json"))
const { buildSync } = require("esbuild")
// TS5 owns the JS compiler API; native TS7 owns package typecheck/build:dts.
const ts = require("typescript")
const tarballs = process.argv.slice(2).map((path) => resolve(path))
assert.equal(tarballs.length, 2, "Provide the agent-client and agent-react tarballs")
// macOS tmpdir may use /var while realpath resolves /private/var. Compare
// canonical paths so the isolation checks use the same directory identity.
const consumer = realpathSync(mkdtempSync(join(tmpdir(), "blade-sdk-consumer-")))
try {
  // Frozen workspace installs cache package files, not necessarily registry
  // metadata. Pack installed peers locally so the proof stays fully offline.
  const peerFiles = {}
  const domRequire = createRequire(require.resolve("react-dom/package.json"))
  // Node ambient types are a declared project dev dependency, not NODE_PATH.
  const nodeTypesManifest = realpathSync(join(root, "web/packages/agent-react/node_modules/@types/node/package.json"))
  const reactTypesRequire = createRequire(require.resolve("@types/react/package.json"))
  const peers = new Map()
  for (const name of ["react", "react-dom", "scheduler", "@types/react", "@types/react-dom", "csstype", "@types/node"]) {
    const resolver = name === "scheduler" ? domRequire : name === "csstype" ? reactTypesRequire : require
    peers.set(name, name === "@types/node" ? nodeTypesManifest : resolver.resolve(`${name}/package.json`))
  }
  const nodeTypeGraph = new Set(["@types/node"])
  for (const [name, manifest] of peers) {
    assert.ok(realpathSync(manifest).startsWith(realpathSync(join(root, "web/node_modules")) + "/"),
      `Peer types must come from installed project dependencies: ${name}`)
    if (nodeTypeGraph.has(name)) {
      const declared = JSON.parse(readFileSync(manifest, "utf8")).dependencies ?? {}
      for (const child of Object.keys(declared)) {
        nodeTypeGraph.add(child)
        if (!peers.has(child)) peers.set(child, createRequire(manifest).resolve(`${child}/package.json`))
      }
    }
    const packed = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", consumer], {
      cwd: dirname(realpathSync(manifest)), encoding: "utf8",
    }))
    peerFiles[name] = `file:${join(consumer, packed[0].filename)}`
  }
  writeFileSync(join(consumer, "package.json"), JSON.stringify({
    private: true, type: "module", dependencies: {
      "@blade-hq/agent-client": `file:${tarballs[0]}`,
      "@blade-hq/agent-react": `file:${tarballs[1]}`,
      ...peerFiles,
    },
  }))
  execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund"], {
    cwd: consumer, stdio: "inherit",
  })
  const imports = [
    "@blade-hq/agent-client", "@blade-hq/agent-client/internal",
    "@blade-hq/agent-react", "@blade-hq/agent-react/internal",
    "@blade-hq/agent-react/rich-input",
  ]
  const entry = join(consumer, "consumer.ts")
  writeFileSync(entry, imports.map((name, index) =>
    `import * as entry${index} from ${JSON.stringify(name)}; console.log(entry${index});`,
  ).concat([
    'import "@blade-hq/agent-react/style.css";',
    'import "@blade-hq/agent-react/style.full.css";',
    'import "@blade-hq/agent-react/chat.css";',
  ]).join("\n"))
  // Bundling visits real JS and CSS graphs, including their external imports.
  const result = buildSync({
    entryPoints: [entry], absWorkingDir: consumer, bundle: true,
    platform: "browser", format: "esm", outdir: join(consumer, "out"),
    write: false, metafile: true,
    loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".svg": "dataurl" },
  })
  for (const input of Object.keys(result.metafile.inputs)) {
    assert.ok(realpathSync(resolve(consumer, input)).startsWith(`${consumer}/`),
      `Packed consumer escaped to workspace source: ${input}`)
  }
  const options = { moduleResolution: ts.ModuleResolutionKind.Bundler, module: ts.ModuleKind.ESNext }
  for (const name of imports) {
    const resolved = ts.resolveModuleName(name, entry, options, ts.sys).resolvedModule
    assert.ok(resolved, `Missing packed declaration: ${name}`)
    assert.ok(realpathSync(resolved.resolvedFileName).startsWith(`${consumer}/`))
    assert.match(resolved.resolvedFileName, /\/dist\/.*\.d\.ts$/)
    assert.ok(readFileSync(resolved.resolvedFileName, "utf8").length > 0)
  }
  // Compile one small consumer and the entire reached declaration graph. The
  // first-party type imports are smoke checks, not a public compatibility list.
  const typeEntry = join(consumer, "types-consumer.ts")
  writeFileSync(typeEntry, [
    'import { BladeClient, AgentSession } from "@blade-hq/agent-client";',
    'import { ChatView } from "@blade-hq/agent-react";',
    'import type { ChatViewProps } from "@blade-hq/agent-react";',
    'import type { PluginConnectorItem } from "@blade-hq/agent-react/internal";',
    'import type { ChatInputProps } from "@blade-hq/agent-react/rich-input";',
    'import type * as ClientInternal from "@blade-hq/agent-client/internal";',
    'export const publicExports = { BladeClient, AgentSession, ChatView };',
    'export type FirstPartySmoke = [ChatViewProps, PluginConnectorItem, ChatInputProps, typeof ClientInternal];',
  ].join("\n"))
  const typeOptions = {
    ...options, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    strict: true, skipLibCheck: false, noEmit: true,
    types: ["react", "react-dom", "node"],
    typeRoots: [join(consumer, "node_modules/@types")],
  }
  const program = ts.createProgram([typeEntry], typeOptions)
  const compilerLib = dirname(realpathSync(ts.getDefaultLibFilePath(typeOptions)))
  for (const source of program.getSourceFiles()) {
    const path = realpathSync(source.fileName)
    assert.ok(path.startsWith(`${consumer}/`) ||
      (dirname(path) === compilerLib && /^lib\..*\.d\.ts$/.test(path.slice(compilerLib.length + 1))),
    `Packed declaration graph escaped to workspace source: ${path}`)
  }
  const diagnostics = ts.getPreEmitDiagnostics(program)
  if (diagnostics.length) {
    console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCanonicalFileName: (file) => file,
      getCurrentDirectory: () => consumer,
      getNewLine: () => "\n",
    }))
    throw new Error(`Packed consumer strict declaration graph failed (${diagnostics.length} diagnostics)`)
  }
  console.log("✔ packed SDK public/internal/rich-input JS, strict declaration graph and CSS resolve without workspace source")
} finally {
  rmSync(consumer, { recursive: true, force: true })
}
