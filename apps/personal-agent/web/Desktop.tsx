import type { DesktopDevice } from '../shared/device';
export interface DesktopUpdateStatus {
  state: 'unavailable' | 'idle' | 'checking' | 'downloading' | 'ready' | 'current' | 'error';
  version: string; nextVersion?: string; percent?: number; detail?: string; enabled: boolean; available: boolean;
}
export interface DesktopAutomationStatus { state: 'available' | 'unavailable'; detail: string }
export interface DesktopStatus { state: string; detail?: string; paired: boolean; loggedIn?: boolean; serverUrl: string; device?: DesktopDevice; updates?: DesktopUpdateStatus; agentDesktop?: DesktopAutomationStatus }
export interface ExtensionFiles { state: 'prepared' | 'updating' | 'idle' | 'failed'; buildId?: string; detail?: string; folder: string }

export interface PersonalAgentDesktop {
  isWindows: boolean;
  startLogin(): Promise<void>;
  cancelLogin(): Promise<void>;
  status(): Promise<DesktopStatus>;
  authChanged(): Promise<void>;
  forget(): Promise<void>;
  openSettings(): Promise<void>;
  requestUpdate?(): Promise<void>;
  notifyNewMessage?(): Promise<void>;
  prepareExtension(): Promise<ExtensionFiles>;
  extensionStatus(): Promise<ExtensionFiles>;
  copyExtensionFolder(): Promise<void>;
  openExtensionFolder(): Promise<void>;
  openExtensionBrowser(browser: 'chrome' | 'edge'): Promise<void>;
}
export const desktop = typeof window === 'undefined' ? undefined : (window as unknown as { personalAgentDesktop?: PersonalAgentDesktop }).personalAgentDesktop;

export async function messageDevice(fallback?: DesktopDevice): Promise<DesktopDevice | undefined> {
  return desktop && fallback ? fallback : desktop ? desktop.status().then(status => status.device).catch(() => fallback) : undefined;
}
