/**
 * 检测页面是否运行在微信自带的窗口里。
 *
 * 微信在所有平台（Windows / Mac / Android / iOS）的内置浏览器 UA 都带 `MicroMessenger`，
 * 这是唯一可用的信号，没有对应的标准 API。企业微信的 UA 同时带 `wxwork` 和 `MicroMessenger`，
 * 单独区分出来，避免把企业微信用户也当成普通微信处理。
 *
 * Windows 微信的 UA 会额外带 `WindowsWechat`，但 Mac 微信是 WebKit 内核、UA 里没有对应标记，
 * 所以桌面端用「是微信 && 不是移动端 UA」来判断，比只匹配关键字可靠。
 */

export type WeChatPlatform = "desktop" | "mobile"

export interface WeChatEnvironment {
  /** 是否在微信（含企业微信）自带的窗口里 */
  isWeChat: boolean
  /** 是否为企业微信 */
  isWeCom: boolean
  /** 微信窗口所在平台；不在微信里时为 null */
  platform: WeChatPlatform | null
}

const MOBILE_UA = /android|iphone|ipad|ipod|mobile/

export function detectWeChatEnvironment(userAgent: string): WeChatEnvironment {
  const ua = userAgent.toLowerCase()
  const isWeChat = ua.includes("micromessenger")

  if (!isWeChat) {
    return { isWeChat: false, isWeCom: false, platform: null }
  }

  return {
    isWeChat: true,
    isWeCom: ua.includes("wxwork"),
    platform: MOBILE_UA.test(ua) ? "mobile" : "desktop",
  }
}

export function detectCurrentWeChatEnvironment(): WeChatEnvironment {
  if (typeof navigator === "undefined") {
    return { isWeChat: false, isWeCom: false, platform: null }
  }
  return detectWeChatEnvironment(navigator.userAgent)
}

/**
 * 是否要弹换浏览器的引导。
 *
 * 嵌入到第三方页面时（embed 模式）不提示：那时页面只占对方页面的一小块，
 * 盖一层全屏遮罩既突兀，用户也没有「换浏览器」这个选项。
 */
export function shouldShowWeChatGuide(options: {
  userAgent: string
  inIframe: boolean
  dismissed: boolean
}): boolean {
  if (options.inIframe || options.dismissed) {
    return false
  }
  return detectWeChatEnvironment(options.userAgent).isWeChat
}
