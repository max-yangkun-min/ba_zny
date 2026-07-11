/**
 * 向宿主页面（parent window）发送桥接消息。
 * 应用作为 iframe 被嵌入时，通过 window.parent.postMessage 向外通信。
 */
export function postToAgent(action: string, payload: Record<string, unknown>) {
  if (window.parent === window) {
    console.warn('[agentBridge] 未在 iframe 中运行，消息无法送达', { action, payload })
    return
  }

  const envelope = {
    __bladeBridge: true,
    direction: 'host-to-agent',
    action,
    payload,
  }

  window.parent.postMessage(envelope, '*')
}
