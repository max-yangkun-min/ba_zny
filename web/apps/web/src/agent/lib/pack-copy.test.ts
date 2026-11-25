import { expect, it } from "vitest"
import { copyDefinitions, resolveCopy } from "./pack-copy-definitions"

it("renders original copy before profile load, keeps hidden copy empty, and expands the product name literally", () => {
  expect(resolveCopy("factory.hero.title", undefined, "Blade AI")).toBe(copyDefinitions["factory.hero.title"].text)
  expect(resolveCopy("factory.hero.badge", "", "Blade AI")).toBe("")
  expect(resolveCopy("home.greeting", "{产品名称} · {product_name} · {other}", "$& AI")).toBe("$& AI · $& AI · {other}")
})
