import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { BladeClient } from "../../../../src/client"
import { BladeConnectionButton, BladeConnectionPanel } from "../../../../src/react"
import { BladeClientProvider } from "../../../../src/react/provider"

describe("Blade connection components", () => {
  it("renders the zero-configuration login action", () => {
    const client = new BladeClient({ baseUrl: "http://blade.example.com", authStorage: false })
    const html = renderToStaticMarkup(
      <BladeClientProvider client={client}>
        <BladeConnectionButton />
      </BladeClientProvider>,
    )

    expect(html).toContain("连接 Blade Agent")
  })

  it("renders address controls and diagnostics", () => {
    const client = new BladeClient({ baseUrl: "http://blade.example.com", authStorage: false })
    const html = renderToStaticMarkup(
      <BladeClientProvider client={client}>
        <BladeConnectionPanel />
      </BladeClientProvider>,
    )

    expect(html).toContain("Blade Agent 服务地址")
    expect(html).toContain("http://blade.example.com")
    expect(html).toContain("技术详情")
  })
})
