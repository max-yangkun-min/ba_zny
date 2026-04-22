export interface VoiceInputError {
  title: string
  description?: string
}

function isIpHost(hostname: string): boolean {
  if (!hostname) {
    return false
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) {
    return true
  }
  return hostname.includes(":")
}

export function buildVoiceInputUnavailableError(): VoiceInputError {
  if (typeof window === "undefined") {
    return { title: "当前浏览器不支持麦克风采集" }
  }

  const { location } = window
  if (!window.isSecureContext && location.protocol === "http:" && isIpHost(location.hostname)) {
    return {
      title: "当前浏览器未开放语音输入",
      description: [
        `你正在通过内网 IP 访问 ${location.origin}。`,
        "Chrome / Edge 可按以下方式手工开启：",
        "1. 打开 chrome://flags/#unsafely-treat-insecure-origin-as-secure",
        "   Edge 请打开 edge://flags/#unsafely-treat-insecure-origin-as-secure",
        "2. 启用该 flag，并填入完整 origin（必须带协议和端口）",
        `   当前可直接填写：${location.origin}`,
        "3. 重启浏览器",
        "4. 重新打开页面，并在站点权限里允许麦克风",
      ].join("\n"),
    }
  }

  return {
    title: "当前浏览器不支持麦克风采集",
    description: "请使用最新版 Chrome / Edge，或改用 HTTPS、localhost 访问。",
  }
}
