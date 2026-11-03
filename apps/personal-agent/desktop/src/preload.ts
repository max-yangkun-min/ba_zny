import { contextBridge, ipcRenderer } from 'electron';

// No raw IPC, credentials, filesystem, arbitrary URLs or command execution.
contextBridge.exposeInMainWorld('personalAgentDesktop', {
  isWindows: process.platform === 'win32',
  startLogin: () => ipcRenderer.invoke('pa:start-login'),
  cancelLogin: () => ipcRenderer.invoke('pa:cancel-login'),
  status: () => ipcRenderer.invoke('pa:status'),
  pair: () => ipcRenderer.invoke('pa:pair'),
  pause: () => ipcRenderer.invoke('pa:pause'),
  forget: () => ipcRenderer.invoke('pa:forget'),
  authChanged: () => ipcRenderer.invoke('pa:auth-changed'),
  openSettings: () => ipcRenderer.invoke('pa:open-settings'),
  requestUpdate: () => ipcRenderer.invoke('pa:request-update'),
  notifyNewMessage: () => ipcRenderer.invoke('pa:notify-new-message'),
  setServer: (url: string) => ipcRenderer.invoke('pa:set-server', url),
  setAutoStart: (enabled: boolean) => ipcRenderer.invoke('pa:set-autostart', enabled),
  setAutoConnect: (enabled: boolean) => ipcRenderer.invoke('pa:set-auto-connect', enabled),
  setAutoUpdate: (enabled: boolean) => ipcRenderer.invoke('pa:set-auto-update', enabled),
  checkUpdate: () => ipcRenderer.invoke('pa:check-update'),
  installUpdate: () => ipcRenderer.invoke('pa:install-update'),
  openAssistant: () => ipcRenderer.invoke('pa:open-assistant'),
  retry: () => ipcRenderer.invoke('pa:retry'),
  prepareExtension: () => ipcRenderer.invoke('pa:prepare-extension'),
  extensionStatus: () => ipcRenderer.invoke('pa:extension-status'),
  copyExtensionFolder: () => ipcRenderer.invoke('pa:copy-extension-folder'),
  openExtensionFolder: () => ipcRenderer.invoke('pa:open-extension-folder'),
  openExtensionBrowser: (browser: 'chrome' | 'edge') => ipcRenderer.invoke('pa:open-extension-browser', browser),
});
