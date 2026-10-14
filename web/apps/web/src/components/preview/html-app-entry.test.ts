// @vitest-environment jsdom

import { describe, expect, it } from "vitest"
import { isViteAppEntryHtml } from "./html-app-entry"

describe("isViteAppEntryHtml", () => {
  it("recognizes a Vite index that loads a source module", () => {
    expect(isViteAppEntryHtml("index.html", '<script type="module" src="/src/main.tsx"></script>')).toBe(true)
    expect(isViteAppEntryHtml("project/index.html", "<script src='./src/main.jsx?x=1' type='module'></script>")).toBe(true)
  })

  it("leaves static HTML and non-entry HTML on the regular renderer", () => {
    expect(isViteAppEntryHtml("index.html", "<main>静态页面</main>")).toBe(false)
    expect(isViteAppEntryHtml("report.html", '<script type="module" src="/src/main.tsx"></script>')).toBe(false)
    expect(isViteAppEntryHtml("index.html", '<script src="/src/main.tsx"></script>')).toBe(false)
    expect(isViteAppEntryHtml("index.html", '<script type="module" src="./src/main.js"></script>')).toBe(false)
  })
})
