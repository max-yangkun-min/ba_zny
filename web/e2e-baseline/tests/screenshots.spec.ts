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



const baseOrigin = new URL(baseUrl).origin

const FACTORY_PAGES: Array<[string, string, (projectId: string) => string]> = [
  ["projects", "项目列表", () => "/projects"],
  ["home", "项目首页", (id) => `/p/${id}`],
  ["chat", "项目对话", (id) => `/p/${id}/chat`],
  ["tasks", "任务看板", (id) => `/p/${id}/tasks`],
  ["files", "文件", (id) => `/p/${id}/files`],
  ["git", "版本记录", (id) => `/p/${id}/git`],
  ["publish", "发布", (id) => `/p/${id}/publish`],
]

const LIVE_PAGES: Array<[string, string, string, string?]> = [
  ["app-market", "应用市场", "/app-market"],
  ["published-apps", "已发布应用", "/apps"],
  ["prod-agents", "生产智能体", "/studio/prod_agents"],
  ["prod-solution", "生产方案", "/studio/prod_solution"],
  ["skill-editor", "技能编辑", "/studio/skill-editor"],
  ["solutions", "方案", "/solutions", "待办清单网页基线确认"],
  ["memories", "我的记忆", "/memories", "回复时先给结论，再分点列理由。"],
]

const ADMIN_PAGES: Array<[string, string, string, (page: Page) => Promise<void>]> = [
  ["admin-overview", "运营中心", "/admin", freezeAdminOverview],
  ["llm-obs", "LLM 观测", "/settings/llm-obs", freezeLlmObservation],
  ["sessions-console", "会话控制台", "/sessions", freezeSessionsConsole],
]

function hasBaseline(name: string) {
  return existsSync(join(screenshotDir, `${name}.png`))
}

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

async function open(page: Page, variant: Variant, path: string) {
  await prepareVariant(page, variant)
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
      test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

      for (const [key, title, path] of FACTORY_PAGES) {
        test(`软件工厂 ${title} ${variant}`, async ({ page }) => {
          const name = `factory-${key}-${variant}`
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
      test.use({ storageState: sampleAccount ? sampleStatePath : storageStatePath })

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
            page.getByText(/^abr_[0-9a-f]+$/),
          ])
        })
      }

      test(`协同空间 ${variant}`, async ({ page }) => {
        const name = `group-chat-${variant}`
        if (!(await needSampleAccount(page, name))) return
        const recorder = await open(page, variant, "/group-chat")
        await page.getByRole("button", { name: "待办清单协同" }).click()
        await expect(page.getByText("首页先保留三栏布局，下周再看使用数据。")).toBeVisible()
        await settle(page, recorder, 20_000)
        await shoot(page, name)
      })
    })

    test.describe("管理员页面（冻结统计数据）", () => {
      for (const [key, title, path, freeze] of ADMIN_PAGES) {
        test(`${title} ${variant}`, async ({ page }) => {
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


    test(`设置对话框各页签 ${variant}`, async ({ page }) => {
      const recorder = await open(page, variant, "/chat")
      await expect(composer(page)).toBeVisible()
      if (variant === "mobile") {
        await page.getByRole("button", { name: "展开左侧栏" }).click()
        await page.getByRole("button", { name: "设置", exact: true }).click()
      } else {
        await page.locator('[aria-label^="账号详情："], [aria-label^="用户菜单："]').first().click()
        await page.getByRole("button", { name: "设置", exact: true }).click()
      }
      const dialog = page.getByRole("dialog", { name: "设置", exact: true })
      await expect(dialog).toBeVisible()
      await expect(dialog.getByRole("tab", { name: "偏好", exact: true })).toBeVisible()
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
