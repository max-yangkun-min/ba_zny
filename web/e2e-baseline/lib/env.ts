import { execSync } from "node:child_process"
import { existsSync } from "node:fs"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
export const packageRoot = resolve(here, "..")
export const repoRoot = resolve(packageRoot, "..", "..")

// 本地 .env（gitignore）里放账号密码；已在 shell 里导出的变量优先。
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
/** 已有登录态文件（Playwright storageState JSON）；设置后跳过登录。 */
export const storageStateInput = optional("BASELINE_STORAGE_STATE")
export const storageStatePath = join(packageRoot, ".auth", "state.json")

/**
 * 录会话样本用的合成账号：专门建的普通权限账号，没有记忆、API Key、私有项目和外部凭据。
 * S4 用它登录；写样本前还会核对 /api/auth/me 确实是这个账号且不是管理员，否则不写样本。
 */
export const sampleAccount = optional("BASELINE_SAMPLE_ACCOUNT")
export const samplePassword = optional("BASELINE_SAMPLE_PASSWORD")
export const sampleStatePath = join(packageRoot, ".auth", "sample.json")

/** 本次运行的标签，写进输出文件名和元数据，默认取当前 commit。 */
export const label = optional("BASELINE_LABEL") ?? gitShortSha()
export const commit = gitShortSha()

/** 请求基线输出目录；提交基线时指向 spec 目录下的 baseline/。 */
export const outDir = toAbsolute(optional("BASELINE_OUT_DIR") ?? "output")

/** 截图基线目录：toHaveScreenshot 的参考图放这里，默认就是已提交的基线。 */
export const screenshotDir = toAbsolute(
  optional("BASELINE_SCREENSHOT_DIR") ??
    join(repoRoot, "docs", "specs", "260924-frontend-refactor", "baseline", "screenshots"),
)

/** 录制样本名（也是文件名），进一致性夹具后以它命名测试用例。 */
export const sampleName = optional("BASELINE_SAMPLE_NAME") ?? "s4-plan-tool-ask"

/** 录制样本输出目录：一致性夹具会自动纳入这里的所有样本。 */
export const recordDir = toAbsolute(
  optional("BASELINE_RECORD_DIR") ??
    join(repoRoot, "web", "packages", "agent-client", "tests", "fixtures", "chat-consistency", "recorded"),
)

/** 场景用到的数据。不设时从当前账号的会话 / 项目里自动挑选。 */
export const sessionA = optional("BASELINE_SESSION_A")
export const sessionB = optional("BASELINE_SESSION_B")
export const richSession = optional("BASELINE_RICH_SESSION")
/**
 * 软件工厂截图用的项目：必须是专门准备、只放合成数据的项目（截图会原样画出项目对话与文件树）。
 * 不设置时不回退到账号里的真实项目。
 */
export const factoryProject = optional("BASELINE_FACTORY_PROJECT")
/** S6 在软件工厂项目页停留多久（从导航起算），用来看清按时间触发的轮询。 */
export const factoryDwellMs = Number(optional("BASELINE_FACTORY_DWELL_MS") ?? 45_000)
export const knowledgeBase = optional("BASELINE_KNOWLEDGE_BASE")

/**
 * S4 发送的消息：要短，但要让智能体调用工具跑一会儿。顺带让它更新计划、最后提一个问题，
 * 这样同一个会话里同时有工具卡、计划面板和未作答的提问卡，可以直接当截图基线的聊天页，
 * 录下的样本也覆盖计划更新和提问两类事件。
 */
export const s4Prompt =
  optional("BASELINE_S4_PROMPT") ??
  "请先用 update_plan 列一个两步计划，然后列出当前工作目录下的文件并统计文件数量，最后用 AskUserQuestion 工具问我下一步想做什么（给两个选项）。"
/** S4 发送后记录多久。 */
export const s4WindowMs = Number(optional("BASELINE_S4_WINDOW_MS") ?? 60_000)
/** 判定「空闲」的网络静默时长。 */
export const idleMs = Number(optional("BASELINE_IDLE_MS") ?? 5_000)
/** 等待空闲的上限。 */
export const idleMaxMs = Number(optional("BASELINE_IDLE_MAX_MS") ?? 60_000)
/** S4 之后等会话结束（为了录样本拿完整 turns）的上限。 */
export const s4SettleMaxMs = Number(optional("BASELINE_S4_SETTLE_MAX_MS") ?? 180_000)
