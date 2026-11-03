import { nativeImage, type BrowserWindow, type NativeImage, type Tray } from 'electron';

export const TRAY_TOOLTIP = 'Personal Agent · 关闭窗口后仍在后台运行';

export function createMessageAttention(window: BrowserWindow, tray: Tray | null, normalIcon: NativeImage | null) {
  // Keep the tray slot clickable while alternating the original icon and a
  // transparent image. No badge or modified product artwork is displayed.
  const blankIcon = nativeImage.createFromBitmap(Buffer.alloc(16 * 16 * 4), { width: 16, height: 16 });
  let blinkTimer: ReturnType<typeof setInterval> | undefined;
  let unread = false;
  const clear = () => {
    clearInterval(blinkTimer);
    blinkTimer = undefined;
    if (!unread) return;
    unread = false;
    if (!window.isDestroyed()) {
      window.flashFrame(false);
    }
    if (tray && !tray.isDestroyed()) {
      if (normalIcon) tray.setImage(normalIcon);
      tray.setToolTip(TRAY_TOOLTIP);
    }
  };
  window.on('focus', clear);
  window.on('closed', clear);
  window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (mainFrame && !inPlace) clear();
  });
  return {
    clear,
    notify() {
      if (process.platform !== 'win32' || unread || window.isDestroyed() || window.isFocused()) return;
      unread = true;
      window.flashFrame(true);
      if (tray && !tray.isDestroyed()) {
        tray.setToolTip('Personal Agent · 有新消息，点击查看');
        if (normalIcon) {
          let visible = false;
          tray.setImage(blankIcon);
          blinkTimer = setInterval(() => {
            if (window.isDestroyed() || window.isFocused() || tray.isDestroyed()) { clear(); return; }
            visible = !visible;
            tray.setImage(visible ? normalIcon : blankIcon);
          }, 500);
          blinkTimer.unref();
        }
      }
    },
  };
}
