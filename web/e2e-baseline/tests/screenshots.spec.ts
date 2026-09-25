import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, type Locator, type Page, test } from "@playwright/test"
import { freezeAdminOverview, freezeLlmObservation, freezeSessionsConsole } from "../lib/admin-fixtures"
import { composer, getJson } from "../lib/app"
import {
  baseUrl,
  factoryProject,
  richSession,
  sampleAccount,
  sampleStatePath,
  screenshotDir,
  storageStatePath,
} from "../lib/env"
import { RequestRecorder } from "../lib/recorder"
import { sampleAccountProblem } from "../lib/sample-account.mjs"
import {
  dynamicMasks,
  freezeMotion,
  maskSessionList,
  prepareVariant,
  VARIANTS,
  type Variant,
  waitFonts,
} from "../lib/stabilize"

/**
 * 内置 Web 关键页面的截图基线：每页浅色 / 深色 / 390px 宽三种。
 * 参考图在 BASELINE_SCREENSHOT_DIR（默认 spec 目录下的 baseline/screenshots）。
 * 生成或更新基线：`pnpm screenshots:update`；对比：`pnpm screenshots`。
 */

// 不用 serial：一张图不一致时其余页面照常比对，一次运行就能看到全部差异（workers 已是 1）

const baseOrigin = new URL(baseUrl).origin

/** 软件工厂截图的页面：[文件名片段, 用例标题, 路径]。项目列表页也只会列出合成账号的合成项目。 */
const FACTORY_PAGES: Array<[string, string, (projectId: string) => string]> = [
  ["projects", "项目列表", () => "/projects"],
  ["home", "项目首页", (id) => `/p/${id}`],
  ["chat", "项目对话", (id) => `/p/${id}/chat`],
  ["tasks", "任务看板", (id) => `/p/${id}/tasks`],
  ["files", "文件", (id) => `/p/${id}/files`],
  ["git", "版本记录", (id) => `/p/${id}/git`],
  ["publish", "发布", (id) => `/p/${id}/publish`],
]

/**
 * 依赖账号实时数据的页面（#3107）：[文件名片段, 用例标题, 路径, 必须看到的合成数据]，用合成账号打开。
 * 有合成数据的页面先确认数据在，避免没准备数据时把空状态写进基线。
 * 应用市场、已发布应用、生产方案、技能编辑是合成账号的空状态（发布应用、建方案、建技能会话都会
 * 起沙盒或改动软件工厂项目，影响已有基线）；定时任务默认日历视图不画停用的任务，所以另有列表视图。
 */
const LIVE_PAGES: Array<[string, string, string, string?]> = [
  ["scheduled", "定时任务", "/scheduled"],
  ["app-market", "应用市场", "/app-market"],
  ["published-apps", "已发布应用", "/apps"],
  ["prod-agents", "生产智能体", "/studio/prod_agents"],
  ["prod-solution", "生产方案", "/studio/prod_solution"],
  ["skill-editor", "技能编辑", "/studio/skill-editor"],
  ["solutions", "方案", "/solutions", "待办清单网页基线确认"],
  ["memories", "我的记忆", "/memories", "回复时先给结论，再分点列理由。"],
]

/** 管理员页面：[文件名片段, 用例标题, 路径, 冻结统计数据]。 */
const ADMIN_PAGES: Array<[string, string, string, (page: Page) => Promise<void>]> = [
  ["admin-overview", "运营中心", "/admin", freezeAdminOverview],
  ["llm-obs", "LLM 观测", "/settings/llm-obs", freezeLlmObservation],
  ["sessions-console", "会话控制台", "/sessions", freezeSessionsConsole],
]

/** 这张图是否已作为基线提交（`settings-*`、`factory-chat-*` 用它区分「必需」与「尚未纳入」）。 */
function hasBaseline(name: string) {
  return existsSync(join(screenshotDir, `${name}.png`))
}

/**
 * 等页面加载完：复用请求记录器的空闲判定（所有普通请求结束后再安静 1.5s）。
 * 超时仍有在途请求时页面可能停在加载或错误状态：直接让用例失败并列出未完成请求，不截图——
 * 否则比对会给出误导性的差异，`screenshots:update` 还会把这种状态写进参照图。
 */
async function settle(page: Page, recorder: RequestRecorder, maxMs: number) {
  const { idle, pending } = await recorder.waitForIdle(1_500, maxMs)
  if (!idle) {
    const description = `${maxMs / 1000}s 内页面没有静默，未完成请求：${pending.join("、") || "（无在途请求，但请求一直没有停）"}`
    test.info().annotations.push({ type: "idle-timeout", description })
    throw new Error(`${description}。未截图，也未写基线`)
  }
  await waitFonts(page)
  await freezeMotion(page)
}

/** 打开页面并等加载完。返回的记录器供之后的交互（切页签等）继续判定空闲。 */
async function open(page: Page, variant: Variant, path: string) {
  await prepareVariant(page, variant)
  // 记录器要在 goto 之前挂上，才能看到首屏请求
  const recorder = new RequestRecorder(page, baseOrigin)
  await page.goto(path)
  await settle(page, recorder, 30_000)
  return recorder
}

async function shoot(page: Page, name: string, extraMasks: Locator[] = []) {
  await maskSessionList(page)
  await expect(page).toHaveScreenshot(`${name}.png`, {
    mask: [...dynamicMasks(page), ...extraMasks],
    timeout: 15_000,
  })
}

for (const variant of VARIANTS) {
  test.describe(variant, () => {
    test(`首页 ${variant}`, async ({ page }) => {
      await open(page, variant, "/chat")
      await expect(composer(page)).toBeVisible()
      await shoot(page, `home-${variant}`)
    })

    test(`聊天页（工具卡 + 计划面板 + 提问卡） ${variant}`, async ({ page }) => {
      // 必填：跳过会让比对「通过」却少了最关键的一页，比对和生成基线都要求提供
      if (!richSession) {
        throw new Error(
          "环境缺少 BASELINE_RICH_SESSION：请设为一个含工具卡、计划面板、未作答提问卡的会话 ID（见 README「准备」）",
        )
      }
      await open(page, variant, `/chat/${richSession}`)
      await expect(composer(page)).toBeVisible()
      await shoot(page, `chat-rich-${variant}`)
    })

    test.describe("软件工厂", () => {
      // 工厂页会把项目的对话、文件树原样画出来，没有可遮罩的范围，所以只能用合成账号下专门准备的
      // 合成项目，不回退到主账号里的真实项目。项目属于合成账号，这组页面用合成账号的登录态打开。
      test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

      for (const [key, title, path] of FACTORY_PAGES) {
        test(`软件工厂 ${title} ${variant}`, async ({ page }) => {
          const name = `factory-${key}-${variant}`
          // 已有基线图时缺配置直接失败；还没纳入基线时明确注解后跳过
          if (!factoryProject || !sampleAccount) {
            if (hasBaseline(name)) {
              throw new Error(
                `已有基线 ${name}.png，但环境缺少 BASELINE_FACTORY_PROJECT 或 BASELINE_SAMPLE_ACCOUNT（合成账号下只放合成数据的软件工厂项目）`,
              )
            }
            test.info().annotations.push({
              type: "baseline-gap",
              description: "工厂截图未纳入基线：需要合成账号与合成项目（见 README）",
            })
            test.skip(true, "工厂截图未纳入基线：需要合成账号与合成项目")
            return
          }
          await open(page, variant, path(factoryProject))
          await shoot(page, name)
        })
      }
    })

    test.describe("实时数据页面", () => {
      // 这些页面画的是账号自己的数据（定时任务、记忆、协同空间……），只能用合成账号下的合成数据，
      // 不回退到主账号。数据怎么准备见 README「实时数据页面的合成数据」。
      test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

      /**
       * 已有基线图时缺合成账号直接失败；还没纳入基线时明确注解后跳过。返回 false 表示已跳过。
       * 登录态可能过期或属于别的账号（没配 BASELINE_SAMPLE_PASSWORD 时不会重新登录），
       * 截图前核对确实是合成账号，否则更新基线时会把别人的数据写进参考图。
       */
      async function needSampleAccount(page: Page, name: string) {
        if (sampleAccount) {
          const problem = sampleAccountProblem(await getJson(page.request, "/api/auth/me"), sampleAccount)
          if (problem) throw new Error(`${problem}：实时数据页面只用合成账号截图`)
          return true
        }
        if (hasBaseline(name)) {
          throw new Error(`已有基线 ${name}.png，但环境缺少 BASELINE_SAMPLE_ACCOUNT（实时数据页面只用合成账号截图）`)
        }
        test.info().annotations.push({ type: "baseline-gap", description: "实时数据页面未纳入基线：需要合成账号" })
        test.skip(true, "实时数据页面未纳入基线：需要合成账号")
        return false
      }

      for (const [key, title, path, seeded] of LIVE_PAGES) {
        test(`${title} ${variant}`, async ({ page }) => {
          const name = `${key}-${variant}`
          if (!(await needSampleAccount(page, name))) return
          await open(page, variant, path)
          if (seeded) await expect(page.getByText(seeded)).toBeVisible()
          await shoot(page, name, [
            // 生产智能体列表里每个角色的编号是按账号生成的随机串
            page.getByText(/^abr_[0-9a-f]+$/),
          ])
        })
      }

      test(`定时任务列表 ${variant}`, async ({ page }) => {
        const name = `scheduled-list-${variant}`
        if (!(await needSampleAccount(page, name))) return
        const recorder = await open(page, variant, "/scheduled")
        await page.getByRole("tab", { name: "任务列表" }).click()
        await expect(page.getByText("每日检查待办清单")).toBeVisible()
        await settle(page, recorder, 20_000)
        await shoot(page, name)
      })

      test(`协同空间 ${variant}`, async ({ page }) => {
        const name = `group-chat-${variant}`
        if (!(await needSampleAccount(page, name))) return
        const recorder = await open(page, variant, "/group-chat")
        // 房间 ID 是随机的，从列表点进去
        await page.getByRole("button", { name: "待办清单协同" }).click()
        await expect(page.getByText("首页先保留三栏布局，下周再看使用数据。")).toBeVisible()
        await settle(page, recorder, 20_000)
        await shoot(page, name)
      })
    })

    test.describe("管理员页面（冻结统计数据）", () => {
      // 管理员页面展示全平台统计与所有用户的会话，换哪个管理员账号看都一样：用主账号登录，
      // 统计接口换成 lib/admin-fixtures.ts 里的固定合成数据，页面上不出现真实数据
      for (const [key, title, path, freeze] of ADMIN_PAGES) {
        test(`${title} ${variant}`, async ({ page }) => {
          // 不是管理员时这几页会退回普通用户视图（真实会话列表）或跳回首页，截下来既不是要比的页面，
          // 更新基线时还会把真实数据写进参考图
          const me = await getJson<{ is_admin?: boolean }>(page.request, "/api/auth/me")
          if (me.is_admin !== true) throw new Error("管理员页面需要 BASELINE_USERNAME 是管理员账号")
          await freeze(page)
          await open(page, variant, path)
          await shoot(page, `${key}-${variant}`)
        })
      }
    })

    test(`技能页 ${variant}`, async ({ page }) => {
      await open(page, variant, "/skills")
      await shoot(page, `skills-${variant}`)
    })

    test(`知识库页 ${variant}`, async ({ page }) => {
      await open(page, variant, "/knowledge")
      await shoot(page, `knowledge-${variant}`)
    })

    test(`设置对话框各页签 ${variant}`, async ({ page }) => {
      const recorder = await open(page, variant, "/chat")
      await expect(composer(page)).toBeVisible()
      if (variant === "mobile") {
        await page.getByRole("button", { name: "展开左侧栏" }).click()
        await page.getByRole("button", { name: "设置", exact: true }).click()
      } else {
        // 侧栏展开时是「账号详情：…」整行按钮，收成窄栏时是「用户菜单：…」头像按钮
        await page.locator('[aria-label^="账号详情："], [aria-label^="用户菜单："]').first().click()
        await page.getByRole("button", { name: "设置", exact: true }).click()
      }
      // 按标题定位设置弹窗：用户菜单本身也是 role=dialog 的弹层，关闭动画期间取 last() 会拿错
      const dialog = page.getByRole("dialog", { name: "设置", exact: true })
      await expect(dialog).toBeVisible()
      // 页签按钮渲染出来再数，count() 不会等待
      await expect(dialog.getByRole("tab", { name: "偏好", exact: true })).toBeVisible()
      // 页签随权限增减：已提交基线图片的页签就是录制账号应当看到的页签，缺了直接失败
      // （删掉一个页签属于回归，不能静默跳过）；没有基线图片的页签按当前账号实际看到的截。
      // 普通比对时 updateSnapshots 默认是 "missing"；只有显式更新基线（all / changed）才不做必需校验
      const mode = test.info().config.updateSnapshots
      const updating = mode === "all" || mode === "changed"
      const tabs: Array<[string, string]> = [
        ["偏好", "general"],
        ["我的资料", "profile"],
        ["设备与连接", "runtime"],
        ["环境变量", "env-buckets"],
        ["API Keys", "api-keys"],
        ["关于", "advanced"],
      ]
      const seen: string[] = []
      for (const [tab, key] of tabs) {
        const button = dialog.getByRole("tab", { name: tab, exact: true })
        const required = !updating && hasBaseline(`settings-${key}-${variant}`)
        if (!(await button.count())) {
          // soft：记下失败但继续比对后面的页签，一次运行看到全部差异
          expect
            .soft(
              required,
              `设置页签「${tab}」已有基线截图 settings-${key}-${variant}.png，但当前页面上找不到它；确属预期删除时删掉该基线图`,
            )
            .toBe(false)
          continue
        }
        await button.first().click()
        await settle(page, recorder, 20_000)
        seen.push(tab)
        await shoot(page, `settings-${key}-${variant}`)
      }
      test.info().annotations.push({ type: "settings-tabs", description: seen.join("、") })
      expect(seen.length).toBeGreaterThan(0)
    })
  })
}
