import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, type Page, test } from "@playwright/test"
import { composer } from "../lib/app"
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

async function shoot(page: Page, name: string) {
  await maskSessionList(page)
  await expect(page).toHaveScreenshot(`${name}.png`, { mask: dynamicMasks(page), timeout: 15_000 })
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
