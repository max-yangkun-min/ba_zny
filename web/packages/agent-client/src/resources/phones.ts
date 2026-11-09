import type { BladeClient } from "../blade-client"

/** 用户接进来的一台手机（= os=android 的 daemon 设备）。 */
export interface PhoneDevice {
  id: string
  /** 展示名，重名时后台会追加序号；用户可以认这个。 */
  label: string
  /** daemon machine_id，即设备身份（ro.serialno）。 */
  machine_id?: string
  os?: string | null
  arch?: string | null
  hostname?: string | null
  daemon_version?: string | null
  created_at: string
  last_seen_at?: string | null
  /** 此刻 daemon 连着后端。手机只有一个连接状态，不再有 adb 概念。 */
  online: boolean
  /** 会话级兼容字段：本次会话是否启用它（账号级列表无此概念）。 */
  enabled?: boolean
  serial?: string
  session_id?: string | null
  model?: string | null
  android_version?: string | null
}

export interface PhoneList {
  phones: PhoneDevice[]
}

/** 用户级接入密钥。设置页只展示它，手机把它填进 App 就能连。 */
export interface PhoneAccessKey {
  key: string
  /**
   * **服务器地址本身**（协议+主机+端口），不带隧道路径。
   *
   * 由服务端从请求来源推导，不接受手填；手机 App 自己补 `/api/mobile/hub`。
   * 用户看到的应该是 `http://agent.ba.test` 这样能一眼认出的地址，而不是一个
   * 他不需要理解、还容易抄错的路径。
   */
  hub_url: string
  /**
   * 手机连接器的下载地址。
   *
   * 默认是服务端的相对路径（`/api/phone/connector.apk`，由后端读构建产物发出去）；
   * 管理员可以配成自己的静态文件地址。相对路径由前端按当前 origin 展开。
   */
  connector_url: string
}

export interface PhonePipeline {
  running: boolean
  /** 最后一帧距今多久；-1 表示还没出过帧。静止画面不出帧是正常的。 */
  last_frame_ago_ms: number
  viewers: number
  width: number
  height: number
  codec: string
  start_error: string
}

export interface PhoneHealth {
  online: boolean
  reason: string
  /** 沙盒已休眠（不是"手机坏了"），前端据此给"打开会话唤醒"而不是"重试"。 */
  dormant: boolean
  pipeline: PhonePipeline | null
}

/**
 * 一台手机在界面上该显示成什么状态。
 *
 * 与 `computerState` 同形同语义：判定只写这一份，界面只管样式和排版。
 * 两边各写一份必然会分叉，然后其中一边的兜底会把另一边的错误盖住。
 */
export type PhoneState = "enabled" | "offline" | "idle"

export function phoneState(phone: PhoneDevice): PhoneState {
  if (phone.enabled) return "enabled"
  return phone.online ? "idle" : "offline"
}

/** 列表顺序：按接入时间，稳定不变；不按在线状态重排。 */
export function sortPhones(phones: PhoneDevice[]): PhoneDevice[] {
  return [...phones].sort((a, b) => {
    const byCreated = (a.created_at ?? "").localeCompare(b.created_at ?? "")
    if (byCreated !== 0) return byCreated
    return a.label.localeCompare(b.label)
  })
}

/** 手机的设备标识，展示时用不会太长的那一截。 */
export function phoneSerialLabel(phone: PhoneDevice): string {
  return (phone.serial ?? phone.machine_id ?? phone.id ?? "").trim()
}

export class PhonesResource {
  constructor(private client: BladeClient) {}

  /** 账号下的全部手机（不含"本次会话是否可用"）。 */
  async listAccount(): Promise<PhoneList> {
    return this.client.json<PhoneList>("GET", "/api/phone/devices")
  }

  /**
   * 当前接入密钥；没有就补一个。
   *
   * **取的时候不轮换**：每次打开设置页都换钥匙会让已配好的手机集体掉线。
   */
  getKey(): Promise<PhoneAccessKey> {
    return this.client.json<PhoneAccessKey>("GET", "/api/phone/key")
  }

  /** 换一把新密钥（旧的立即失效）。 */
  resetKey(): Promise<{ key: string }> {
    return this.client.json<{ key: string }>("POST", "/api/phone/key/reset")
  }

  /** 作废密钥；设备记录保留，用户下次取密钥会得到一把新的。 */
  async revokeKey(): Promise<void> {
    await this.client.fetch("DELETE", "/api/phone/key")
  }

  async remove(phoneId: string): Promise<void> {
    await this.client.fetch("DELETE", `/api/phone/devices/${encodeURIComponent(phoneId)}`)
  }

  /** 本次会话能用的手机 + 账号下的其他手机。 */
  listForSession(sessionId: string): Promise<PhoneList> {
    return this.client.json<PhoneList>(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/phones`,
    )
  }

  setEnabled(sessionId: string, phoneId: string, enabled: boolean): Promise<PhoneDevice> {
    return this.client.json<PhoneDevice>(
      "PUT",
      `/api/sessions/${encodeURIComponent(sessionId)}/phones/${encodeURIComponent(phoneId)}/enabled`,
      { enabled },
    )
  }

  health(sessionId: string, phoneId: string): Promise<PhoneHealth> {
    return this.client.json<PhoneHealth>(
      "GET",
      `/api/sessions/${encodeURIComponent(sessionId)}/phones/${encodeURIComponent(phoneId)}/health`,
    )
  }

  /**
   * WHEP 信令：POST 一个 SDP offer，拿到 answer。
   *
   * 走 `textFromInit` 而不是 `json()`：SDP 是纯文本，`json()` 会强制序列化成
   * JSON；也不能用裸 `fetch`，那会丢掉 bearer token。
   */
  async whep(sessionId: string, phoneId: string, offerSdp: string): Promise<string> {
    return this.client.textFromInit(
      `/api/sessions/${encodeURIComponent(sessionId)}/phones/${encodeURIComponent(phoneId)}/whep`,
      {
        method: "POST",
        body: offerSdp,
        headers: { "content-type": "application/sdp" },
      },
    )
  }

  /** 用户点「刷新画面」：让后台重新确认隧道服务并忘掉记住的 token。 */
  async wake(sessionId: string, phoneId: string): Promise<void> {
    await this.client.json(
      "POST",
      `/api/sessions/${encodeURIComponent(sessionId)}/phones/${encodeURIComponent(phoneId)}/wake`,
    )
  }
}
