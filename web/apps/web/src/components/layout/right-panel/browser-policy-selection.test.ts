import { beforeEach, describe, expect, it } from "vitest"
import { useUiStore } from "@/agent"
import { seedOriginalProfile } from "@/agent/test/pack-profile-fixture"
import { clearDisabledBrowserSelection } from "./use-browser-mirror-available"
import { buildPlainFileAreaTabs, resolveActivePlainFileAreaTab } from "./tab-resolution"

describe("disabled browser selection", () => {
  beforeEach(() => {seedOriginalProfile(); useUiStore.setState({ activeRightTab:"browser", browserSelectedSessionId:"paid" })})
  it("leaves the active panel and re-enables only its entrance", () => {
    clearDisabledBrowserSelection("paid")
    const state = useUiStore.getState()
    expect(state.browserSelectedSessionId).toBeNull()
    expect(state.activeRightTab).toBe("preview")
    expect(buildPlainFileAreaTabs({hasPlan:false,hasBrowserMirror:false})).not.toContain("browser")
    expect(buildPlainFileAreaTabs({hasPlan:false,hasBrowserMirror:true})).toContain("browser")
    expect(resolveActivePlainFileAreaTab({storeTab:state.activeRightTab,hasBrowserMirror:true,browserSelectedInSession:false,hasPlan:false,planTabActive:false,filePreviewMode:"preview"})).toBe("preview")
  })
  it("keeps another session's selection", () => {
    clearDisabledBrowserSelection("free")
    expect(useUiStore.getState().browserSelectedSessionId).toBe("paid")
  })
})
