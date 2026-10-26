interface DesktopStatus { state: string; detail?: string; paired: boolean; serverUrl: string }

export interface PersonalAgentDesktop {
  startLogin(): Promise<void>;
  cancelLogin(): Promise<void>;
  status(): Promise<DesktopStatus>;
  authChanged(): Promise<void>;
  forget(): Promise<void>;
  openSettings(): Promise<void>;
}
export const desktop = typeof window === 'undefined' ? undefined : (window as unknown as { personalAgentDesktop?: PersonalAgentDesktop }).personalAgentDesktop;
