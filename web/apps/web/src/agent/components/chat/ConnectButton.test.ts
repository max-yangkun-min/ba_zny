import { describe, expect, it } from "vitest"
import { OFFICE_CONNECTORS, REPOSITORY_CONNECTORS } from "./ConnectButton"

describe("ConnectButton connector catalog", () => {
  it("shows the requested repository connectors with only GitHub enabled", () => {
    expect(REPOSITORY_CONNECTORS.map(({ label }) => label)).toEqual(["GitHub", "GitLab", "Gitea"])
    expect(REPOSITORY_CONNECTORS.map(({ provider }) => provider ?? null)).toEqual(["github", null, null])
  })

  it("shows the requested office connectors with only Feishu enabled", () => {
    expect(OFFICE_CONNECTORS.map(({ label }) => label)).toEqual(["飞书", "企业微信", "钉钉"])
    expect(OFFICE_CONNECTORS.map(({ provider }) => provider ?? null)).toEqual(["feishu", "wecom", null])
  })

  it("does not depend on remote connector icons", () => {
    const connectors = [...REPOSITORY_CONNECTORS, ...OFFICE_CONNECTORS]
    expect(connectors.every(({ iconUrl }) => !iconUrl || iconUrl.startsWith("/"))).toBe(true)
  })
})
