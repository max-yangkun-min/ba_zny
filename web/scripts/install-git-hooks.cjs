/**
 * Root `prepare` hook: point git at repo .githooks when cloning a real repo.
 * No-op without .git (Docker, CI, tarball) so `pnpm install` does not need git.
 */
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { execSync } = require("node:child_process");

const webDir = join(__dirname, "..");
const repoRoot = join(webDir, "..");
if (!existsSync(join(repoRoot, ".git"))) {
  process.exit(0);
}
try {
  execSync("git config core.hooksPath .githooks", {
    cwd: repoRoot,
    stdio: "inherit",
  });
} catch {
  process.exit(0);
}
