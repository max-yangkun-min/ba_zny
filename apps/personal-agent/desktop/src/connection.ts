import type { Settings } from './settings';
import type { AgentDesktopStatus } from '@agent/desktop/daemon-manager';

export interface Pairing { userId: string; baUrl: string; daemonKey: string }
export interface Daemon {
  connect(url: string, identity: { userId: string; daemonKey: string }): Promise<void>;
  shutdown(): Promise<void>;
  getStatus(): { state: string; pid: number | null; detail?: string; agentDesktop?: AgentDesktopStatus };
}

/** Main process owns identity and credentials. All methods are serialized by the IPC host. */
export class Connection {
  private currentOwner: string | null = null;
  constructor(
    readonly settings: Settings,
    private daemon: Daemon,
    private profile: () => Promise<string | null>,
    private pairing: () => Promise<Pairing>,
    private save: () => void,
  ) {}

  status() {
    const status = this.daemon.getStatus();
    return {
      serverUrl: this.settings.serverUrl,
      loggedIn: Boolean(this.currentOwner),
      paired: Boolean(this.settings.pairedUserId),
      autoConnect: this.settings.autoConnect,
      state: !this.settings.pairedUserId ? 'unpaired' : this.settings.paused ? 'paused' : status.state,
      detail: status.detail,
      agentDesktop: status.agentDesktop,
    };
  }

  async refresh() {
    if (!this.settings.serverUrl) return;
    const owner = await this.identify();
    if (owner && !this.settings.pairedUserId && this.settings.autoConnect && !this.settings.paused) {
      await this.start(owner);
      this.settings.pairedUserId = owner;
      this.save();
      return;
    }
    if (owner && this.settings.autoConnect && this.settings.pairedUserId === owner && !this.settings.paused && !this.daemon.getStatus().pid) {
      await this.start(owner);
    }
  }

  private async identify() {
    let owner: string | null;
    try { owner = await this.profile(); }
    catch {
      this.currentOwner = null;
      // Without a confirmed current owner the desktop must not keep serving local tools.
      await this.daemon.shutdown();
      throw new Error('暂时无法确认登录状态，本机连接已断开，请重试');
    }
    this.currentOwner = owner;
    if (this.settings.pairedUserId && owner !== this.settings.pairedUserId) {
      await this.forget();
    }
    return owner;
  }

  async pair() {
    const owner = await this.identify();
    if (!owner) throw new Error('请先在 Personal Agent 主窗口登录');
    await this.daemon.shutdown();
    await this.start(owner);
    this.settings.pairedUserId = owner;
    this.settings.paused = false;
    this.save();
  }

  async pause() {
    this.settings.paused = true;
    this.save();
    await this.daemon.shutdown();
  }

  async forget() {
    this.settings.pairedUserId = null;
    this.settings.paused = true;
    this.save();
    await this.daemon.shutdown();
  }

  async setAutoConnect(enabled: boolean) {
    this.settings.autoConnect = enabled;
    this.settings.paused = !enabled;
    this.save();
    if (enabled) await this.refresh();
    else await this.daemon.shutdown();
  }

  async changeServer(url: string) {
    await this.forget();
    this.currentOwner = null;
    this.settings.serverUrl = url;
    this.settings.paused = !this.settings.autoConnect;
    this.save();
  }

  private async start(owner: string) {
    const pairing = await this.pairing();
    if (pairing.userId !== owner) {
      await this.forget();
      throw new Error('登录账号已变化，请重新连接这台电脑');
    }
    const url = new URL(pairing.baUrl);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || !pairing.daemonKey) {
      throw new Error('服务未返回有效的本机连接配置');
    }
    await this.daemon.connect(url.origin, { userId: owner, daemonKey: pairing.daemonKey });
  }
}
