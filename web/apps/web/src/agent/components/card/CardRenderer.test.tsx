import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import "../../cards/register"
import { CardRenderer } from "./CardRenderer"

it("renders an archived card of a removed type as a warning", () => {
  const html = renderToStaticMarkup(<CardRenderer raw={JSON.stringify({ type: "travel-plan", title: "历史行程", data: {} })} />)
  expect(html).toContain("未知的卡片类型: travel-plan")
})
