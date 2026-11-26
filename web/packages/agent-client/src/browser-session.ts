import type { UserInfo } from "./resources/auth"

/** Opt in only for a host that owns the browser login and its local caches. */
export interface BrowserSessionOptions {
  /** Changes on login, credential replacement or logout. Null while signed out. */
  epoch(): number | null
  userId(): string | undefined
  changed(): void
  expired(): void
  socketVerified(user: UserInfo): void
}

type BrowserSessionObserver = Pick<BrowserSessionOptions, "epoch" | "userId"> &
  Partial<Pick<BrowserSessionOptions, "changed" | "expired">>

type CheckResult = { user: UserInfo; renewed: boolean } | "unavailable" | undefined

export class BrowserSession {
  private retired = false
  private pending?: { epoch: number; promise: Promise<CheckResult> }

  constructor(
    readonly host: BrowserSessionObserver,
    private readonly me: () => Promise<Response>,
    private readonly refresh: () => Promise<number>,
  ) {}

  assertPageActive(): void {
    if (this.retired) throw new DOMException("登录账号已更换，正在重新加载页面", "AbortError")
  }

  check(epoch: number, renew: boolean): Promise<CheckResult> {
    if (this.retired || this.host.epoch() !== epoch) return Promise.resolve(undefined)
    if (this.pending?.epoch === epoch) return this.pending.promise
    const promise = this.confirm(epoch, renew).catch(() => "unavailable" as const).finally(() => {
      if (this.pending?.promise === promise) this.pending = undefined
    })
    this.pending = { epoch, promise }
    return promise
  }

  private async confirm(epoch: number, renew: boolean): Promise<CheckResult> {
    // Only BA can confirm whether a business 401 belongs to this login.
    let response = await this.me()
    let renewed = false
    if (response.status === 401 && renew && this.host.epoch() === epoch) {
      const status = await this.refresh()
      renewed = status >= 200 && status < 300
      if (this.host.epoch() !== epoch) return
      if (!renewed && status !== 401) return "unavailable"
      response = await this.me()
    }
    if (this.host.epoch() !== epoch) return
    if (response.status === 401) {
      this.host.expired?.()
    } else if (response.ok) {
      const user: UserInfo = await response.json()
      if (this.host.epoch() !== epoch) return
      if (!user.id) return "unavailable"
      if (user.id === this.host.userId()) return { user, renewed }
      if (this.host.changed) {
        this.retired = true
        this.host.changed()
      }
    } else {
      return "unavailable"
    }
  }
}
