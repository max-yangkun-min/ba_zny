interface DesktopStatus { state: string; detail?: string; paired: boolean; serverUrl: string }

export interface PersonalAgentDesktop {
  status(): Promise<DesktopStatus>;
  authChanged(): Promise<void>;
  forget(): Promise<void>;
  openSettings(): Promise<void>;
}
export const desktop = (window as unknown as { personalAgentDesktop?: PersonalAgentDesktop }).personalAgentDesktop;
