const { execFileSync } = require("node:child_process")
const { appendFileSync } = require("node:fs")

function isDocumentation(path) {
  if (!path.endsWith(".md")) return false
  // These files are runtime inputs, even when named README.md or AGENTS.md.
  if (/(^|\/)(fixtures|testdata|__snapshots__)(\/|$)/.test(path)) return false
  if (/^(builtin\/(skills|templates)\/|host\/src\/blade_agent\/host\/solutions\/|apps\/[^/]+\/solutions?\/)/.test(path)) return false
  if (/^(docs\/|web\/docs\/|\.claude\/)/.test(path)) return true
  if (/(^|\/)(prompts|skills|templates|solutions?)(\/|$)/.test(path)) return false
  return /(^|\/)(README|AGENTS|CLAUDE|CONTRIBUTING|SECURITY|CHANGELOG|LICENSE|THIRD_PARTY_NOTICES|DESIGN)\.md$/.test(path)
    || path === ".github/pull_request_template.md"
    || /^web\/packages\/[^/]+\/public-api\.md$/.test(path)
}

function documentationOnly(paths) {
  return paths.length > 0 && paths.every(isDocumentation)
}

function select(eventName, cwd = process.cwd()) {
  if (eventName !== "pull_request") return false
  // Compare the merged tree with base, so newer base commits are excluded.
  // --no-renames includes both old and new paths.
  const paths = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"],
    { cwd, encoding: "utf8" }).split("\0").filter(Boolean)
  const only = documentationOnly(paths)
  console.log(`${paths.length} changed paths; documentation only: ${only}`)
  if (only) execFileSync("git", ["diff", "--check", "HEAD^1", "HEAD"], { cwd, stdio: "inherit" })
  return only
}

if (require.main === module) {
  appendFileSync(process.env.GITHUB_OUTPUT, `only=${select(process.env.GITHUB_EVENT_NAME)}\n`)
}

module.exports = { isDocumentation, documentationOnly, select }
