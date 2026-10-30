interface ReadyUpdate { state: string; nextVersion?: string }
interface ConfirmationOptions {
  status: () => ReadyUpdate;
  active: () => boolean;
  confirm: (version: string) => Promise<{ response: number }>;
  install: () => void;
}

/** All native install entry points require a fresh, explicit user decision. */
export class UpdateConfirmation {
  private pending?: Promise<void>;
  constructor(private options: ConfirmationOptions) {}

  request(): Promise<void> {
    if (this.pending) return this.pending;
    const current = this.options.status();
    if (!this.options.active() || current.state !== 'ready' || !current.nextVersion) return Promise.resolve();
    this.pending = this.ask(current.nextVersion).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async ask(version: string): Promise<void> {
    const result = await this.options.confirm(version);
    const current = this.options.status();
    if (result.response === 0 && this.options.active() && current.state === 'ready' && current.nextVersion === version) {
      // Do not await the native quit queue from inside a queued IPC handler.
      this.options.install();
    }
  }
}
