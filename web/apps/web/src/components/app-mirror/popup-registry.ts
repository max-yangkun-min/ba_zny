// 「电脑镜像」独立窗口的打开状态登记：AppMirrorViewer 弹出新窗口（见
// pages/AppMirrorPage.tsx）时把 window.open 返回的引用登记进来，RightPanel 的
// 自动跳转和 event-bridge 的 _maybeRevealComputerMirrorPanel 据此判断——用户
// 已经在独立窗口里围观时，不该再抢占当前聊天面板的标签页（真实反馈：外置标签
// 和面板里的「电脑镜像」标签是完全独立的两块画面，agent 一操作镜像，面板还是
// 会把用户正看着的其它标签页拽走）。
//
// 用 Window 引用 + .closed 查询判活，不维护额外的开/关事件同步：用户关掉弹窗
// 这个动作不会有任何消息通知回主窗口，只能在需要判断时惰性探活。
const popups = new Map<string, Window>()

export function registerAppMirrorPopup(sessionId: string, win: Window | null) {
  if (win) popups.set(sessionId, win)
}

export function isAppMirrorPopupOpen(sessionId: string): boolean {
  const win = popups.get(sessionId)
  if (!win) return false
  if (win.closed) {
    popups.delete(sessionId)
    return false
  }
  return true
}
