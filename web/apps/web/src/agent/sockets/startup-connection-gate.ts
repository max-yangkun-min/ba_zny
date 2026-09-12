/**
 * 启动连接门控。
 *
 * 冷启动时 socket 可能被两条路径抢着连：构造器看到 localStorage 里的旧 token 就连一次，
 * 随后 `hydrateFromCookie` 拿到权威身份又 `reconnect()` 一次。表现是两次握手、两次
 * 断开重连，服务端也会看到重复的会话注册。
 *
 * 这里只做一件事：Web 启动协调器在身份确认前把连接扣住，socket 层把连接需求记下来，
 * 门控打开后只连一次。扣住期间「需要连接」和「已连接」是两回事。
 *
 * 默认不扣住——浏览器扩展等宿主有自己的连接时序，它们不调用这里就完全不受影响。
 * 正常断线重连也不经过门控：那时身份已经确认、门控早就打开了。
 */

let held = false
const listeners = new Set<() => void>()

export function holdSocketConnection(): void {
  if (held) return
  held = true
}

export function releaseSocketConnection(): void {
  if (!held) return
  held = false
  for (const listener of [...listeners]) listener()
}

export function isSocketConnectionHeld(): boolean {
  return held
}

export function onSocketConnectionReleased(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}
