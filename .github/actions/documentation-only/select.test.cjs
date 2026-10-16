const assert = require("node:assert/strict")
const { test } = require("node:test")
const { isDocumentation, documentationOnly, select } = require("./select.cjs")

test("the actual documentation PR 3705 selects only quick checks", () => {
  const paths = require("./pr-3705.json")
  assert.equal(paths.length, 24)
  assert.equal(documentationOnly(paths), true)
})

test("runtime markdown keeps its consumers selected", () => {
  for (const path of [
    "builtin/skills/browser/SKILL.md",
    "builtin/templates/software-factory-starter/README.md",
    "host/src/blade_agent/host/solutions/builtin/app-dev/skills/deploy/SKILL.md",
    "apps/personal-agent/solution/AGENTS.md",
    "host/tests/fixtures/context/AGENTS.md",
    "ba/internal/testkit/testdata/README.md",
    "web/packages/agent-client/src/prompts/system.md",
    "host/src/blade_agent/host/solutions/AGENTS.md.j2",
    "web/apps/web/src/help.md",
  ]) assert.equal(isDocumentation(path), false, path)
})

test("mixed changes, renames and empty lists retain code checks", () => {
  for (const path of [
    "host/src/blade_agent/host/sessions/service.py",
    "ba/internal/runner/runner.go",
    "web/packages/agent-client/src/index.ts",
    "web/pnpm-lock.yaml",
    ".github/workflows/ci.yml",
  ]) assert.equal(documentationOnly(["README.md", path]), false, path)
  assert.equal(documentationOnly(["README.md", "system.md"]), false)
  assert.equal(documentationOnly(["docs/guide.md", "README.md"]), true)
  assert.equal(documentationOnly([]), false)
})

test("manual runs select code checks without reading git", () => {
  assert.equal(select("workflow_dispatch", "/missing-checkout"), false)
})

const { execFileSync } = require("node:child_process")
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require("node:fs")
const { tmpdir } = require("node:os")
const { join } = require("node:path")

test("real merge refs handle deleted files, special names and runtime renames", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "ci-doc-selection-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim()
  git("init", "-b", "base")
  git("config", "user.email", "ci@example.invalid")
  git("config", "user.name", "CI test")
  writeFileSync(join(cwd, "README.md"), "guide\n")
  writeFileSync(join(cwd, "prompt.md"), "runtime\n")
  git("add", ".")
  git("commit", "-m", "base")
  const base = git("rev-parse", "HEAD")
  git("checkout", "-b", "docs")
  mkdirSync(join(cwd, "docs"))
  writeFileSync(join(cwd, "docs/有 空格\n的说明.md"), "guide\n")
  git("rm", "README.md")
  git("add", ".")
  git("commit", "-m", "docs")
  git("checkout", "base")
  writeFileSync(join(cwd, "main-only.js"), "// main advanced\n")
  git("add", "main-only.js")
  git("commit", "-m", "advance base independently")
  git("merge", "--no-ff", "docs", "-m", "merge docs")
  assert.equal(select("pull_request", cwd), true)
  const output = join(cwd, "action-output")
  execFileSync(process.execPath, [join(__dirname, "select.cjs")], {
    cwd, env: { ...process.env, GITHUB_EVENT_NAME: "pull_request", GITHUB_OUTPUT: output },
  })
  assert.equal(readFileSync(output, "utf8"), "only=true\n")
  // A depth=2 checkout contains the merge tree and its base parent.
  const shallow = join(cwd, "shallow")
  execFileSync("git", ["clone", "--depth=2", `file://${cwd}`, shallow], { stdio: "pipe" })
  assert.equal(select("pull_request", shallow), true)
  git("checkout", "-b", "rename", base)
  git("mv", "prompt.md", "CLAUDE.md")
  git("commit", "-m", "rename runtime input")
  git("checkout", "-b", "rename-base", base)
  git("merge", "--no-ff", "rename", "-m", "merge rename")
  assert.equal(select("pull_request", cwd), false)
  git("checkout", "-b", "whitespace", base)
  writeFileSync(join(cwd, "README.md"), "trailing space \n")
  git("add", "README.md")
  git("commit", "-m", "bad documentation")
  git("checkout", "-b", "whitespace-base", base)
  git("merge", "--no-ff", "whitespace", "-m", "merge bad documentation")
  assert.throws(() => select("pull_request", cwd))
})
