import { describe, expect, it } from "vitest"
import { parseLogoUrls } from "./BrandLogos"

describe("parseLogoUrls", () => {
  it("keeps ordered HTTP logo URLs", () => {
    expect(
      parseLogoUrls([
        "http://assets.test/ours.png",
        "https://assets.test/theirs.svg",
      ]),
    ).toEqual([
      "http://assets.test/ours.png",
      "https://assets.test/theirs.svg",
    ])
  })

  it("rejects empty, malformed and executable values", () => {
    expect(
      parseLogoUrls([
        "",
        "javascript:alert(1)",
        "data:image/png;base64,abc",
        "/images/local.png",
        null,
      ]),
    ).toEqual([])
    expect(parseLogoUrls("http://assets.test/logo.png")).toEqual([])
  })
})

