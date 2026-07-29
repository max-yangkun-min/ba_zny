import { describe, expect, it } from "vitest"
import { detectWeChatEnvironment, shouldShowWeChatGuide } from "./wechat-browser"

const WINDOWS_WECHAT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/107.0.0.0 Safari/537.36 NetType/WIFI MicroMessenger/7.0.20.1781(0x6700143B) WindowsWechat(0x6309091b) XWEB/8555 Flue"

const MAC_WECHAT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) MicroMessenger/3.8.10(0x13080a10) Safari/605.1.15"

const ANDROID_WECHAT =
  "Mozilla/5.0 (Linux; Android 13; 2203121C Build/TKQ1.220829.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/116.0.0.0 Mobile Safari/537.36 XWEB/1160055 MicroMessenger/8.0.46.2540(0x28002E37) WeChat/arm64 Weixin NetType/WIFI"

const IOS_WECHAT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_2_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.46(0x18002e2b) NetType/WIFI Language/zh_CN"

const WECOM_WINDOWS =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.164 Safari/537.36 MicroMessenger/3.1.10 WindowsWechat wxwork/3.1.10 WeChat"

const CHROME_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"

const EDGE_DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36 Edg/126.0.0.0"

describe("detectWeChatEnvironment", () => {
  it("treats Windows WeChat as desktop", () => {
    expect(detectWeChatEnvironment(WINDOWS_WECHAT)).toEqual({
      isWeChat: true,
      isWeCom: false,
      platform: "desktop",
    })
  })

  it("treats Mac WeChat as desktop even without a platform marker", () => {
    expect(detectWeChatEnvironment(MAC_WECHAT).platform).toBe("desktop")
  })

  it("treats Android and iOS WeChat as mobile", () => {
    expect(detectWeChatEnvironment(ANDROID_WECHAT).platform).toBe("mobile")
    expect(detectWeChatEnvironment(IOS_WECHAT).platform).toBe("mobile")
  })

  it("marks WeCom separately", () => {
    expect(detectWeChatEnvironment(WECOM_WINDOWS)).toEqual({
      isWeChat: true,
      isWeCom: true,
      platform: "desktop",
    })
  })

  it("leaves normal browsers alone", () => {
    for (const ua of [CHROME_DESKTOP, EDGE_DESKTOP]) {
      expect(detectWeChatEnvironment(ua)).toEqual({
        isWeChat: false,
        isWeCom: false,
        platform: null,
      })
    }
  })
})

describe("shouldShowWeChatGuide", () => {
  const base = { userAgent: WINDOWS_WECHAT, inIframe: false, dismissed: false }

  it("shows the guide inside WeChat", () => {
    expect(shouldShowWeChatGuide(base)).toBe(true)
  })

  it("stays quiet in a normal browser", () => {
    expect(shouldShowWeChatGuide({ ...base, userAgent: CHROME_DESKTOP })).toBe(false)
  })

  it("stays quiet once dismissed", () => {
    expect(shouldShowWeChatGuide({ ...base, dismissed: true })).toBe(false)
  })

  it("stays quiet when embedded in another page", () => {
    expect(shouldShowWeChatGuide({ ...base, inIframe: true })).toBe(false)
  })
})
