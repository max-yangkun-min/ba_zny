import { execSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const packageRoot = resolve(here, "..")
export const repoRoot = resolve(packageRoot, "..", "..")

const envFile = join(packageRoot, ".env")
if (existsSync(envFile)) {
  process.loadEnvFile(envFile)
}

function optional(name: string): string | undefined {
  const value = process.env[name]?.trim()
  return value ? value : undefined
}

function toAbsolute(path: string): string {
  return isAbsolute(path) ? path : resolve(packageRoot, path)
}

function gitShortSha(): string {
  try {
    return execSync("git rev-parse --short=9 HEAD", { cwd: repoRoot }).toString().trim()
  } catch {
    return "unknown"
  }
}

/** 被测前端地址。默认是 `vite preview` 的默认端口，本身不指向任何后端。 */
export const baseUrl = (optional("BASELINE_BASE_URL") ?? "http://localhost:4173").replace(/\/+$/, "")

/**
 * 能走完真实 OAuth 登录的地址（回调地址已在 blade-oauth 注册的那个 origin）。
 * 本地 preview 的 origin 通常不在注册列表里，所以在这里登录，再把 cookie 搬到 baseUrl 的域名下。
 * 不设时直接在 baseUrl 上登录（适合直接测已部署实例）。
 */
export const loginUrl = (optional("BASELINE_LOGIN_URL") ?? baseUrl).replace(/\/+$/, "")
export const username = optional("BASELINE_USERNAME")
export const password = optional("BASELINE_PASSWORD")
export const storageStateInput = optional("BASELINE_STORAGE_STATE")
export const storageStatePath = join(packageRoot, ".auth", "state.json")

export const sampleAccount = optional("BASELINE_SAMPLE_ACCOUNT")
export const samplePassword = optional("BASELINE_SAMPLE_PASSWORD")
export const sampleStatePath = join(packageRoot, ".auth", "sample.json")

export const label = optional("BASELINE_LABEL") ?? gitShortSha()
export const commit = gitShortSha()

export const outDir = toAbsolute(optional("BASELINE_OUT_DIR") ?? "output")

export const screenshotDir = toAbsolute(
  optional("BASELINE_SCREENSHOT_DIR") ??
    join(repoRoot, "docs", "specs", "260924-frontend-refactor", "baseline", "screenshots"),
)

export const sampleName = optional("BASELINE_SAMPLE_NAME") ?? "s4-plan-tool-ask"

export const recordDir = toAbsolute(
  optional("BASELINE_RECORD_DIR") ??
    join(repoRoot, "web", "packages", "agent-client", "tests", "fixtures", "chat-consistency", "recorded"),
)

export const sessionA = optional("BASELINE_SESSION_A")
export const sessionB = optional("BASELINE_SESSION_B")
export const richSession = optional("BASELINE_RICH_SESSION")
export const factoryProject = optional("BASELINE_FACTORY_PROJECT")
export const factoryDwellMs = Number(optional("BASELINE_FACTORY_DWELL_MS") ?? 45_000)

export const s4Prompt =
  optional("BASELINE_S4_PROMPT") ??
  "请先用 update_plan 列一个两步计划，然后列出当前工作目录下的文件并统计文件数量，最后用 AskUserQuestion 工具问我下一步想做什么（给两个选项）。"
export const s4WindowMs = Number(optional("BASELINE_S4_WINDOW_MS") ?? 60_000)
export const idleMs = Number(optional("BASELINE_IDLE_MS") ?? 5_000)
export const idleMaxMs = Number(optional("BASELINE_IDLE_MAX_MS") ?? 60_000)
export const s4SettleMaxMs = Number(optional("BASELINE_S4_SETTLE_MAX_MS") ?? 180_000)
