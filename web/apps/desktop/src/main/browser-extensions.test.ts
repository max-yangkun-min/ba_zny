import { beforeEach, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({ execute: vi.fn() }))
vi.mock("node:child_process", () => ({ execFile: (...args: unknown[]) => fixture.execute(...args) }))
import { openBrowserExtensions } from "./browser-extensions"

beforeEach(() => {
  fixture.execute.mockReset().mockImplementation((_file, _args, _options, callback) => callback(null, "", ""))
})

it.each([['chrome', 'chrome://extensions/'], ['edge', 'edge://extensions/']] as const)("opens %s's own extension page in the selected executable", async (browser, url) => {
  const executable = "C:\\Users\\O'Brien\\browser.exe"
  await openBrowserExtensions(browser, executable)
  const [file, args, options] = fixture.execute.mock.calls[0]
  expect(file).toBe('powershell.exe')
  expect(args.slice(0, 3)).toEqual(['-NoProfile', '-NonInteractive', '-EncodedCommand'])
  const script = Buffer.from(args[3], 'base64').toString('utf16le')
  expect(script).toContain(`$url = '${url}'`)
  expect(script).toContain("$executable = 'C:\\Users\\O''Brien\\browser.exe'")
  expect(options).toEqual({ windowsHide: true, timeout: 20000 })
})

it("reports an actionable manual address when opening or verifying the page fails", async () => {
  fixture.execute.mockImplementation((_file, _args, _options, callback) => callback(new Error('focus changed'), '', ''))
  await expect(openBrowserExtensions('edge', 'edge.exe')).rejects.toThrow('请在所选浏览器地址栏输入 edge://extensions/')
})
