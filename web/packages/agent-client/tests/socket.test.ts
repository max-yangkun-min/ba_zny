import { beforeEach, describe, expect, it, vi } from "vitest"
import { createSocket } from "../src/socket"

const ioMock = vi.hoisted(() => vi.fn())
vi.mock("socket.io-client", () => ({ io: ioMock }))

describe("Socket.IO 鉴权", () => {
  beforeEach(() => ioMock.mockClear())

  it("凭据只进入 auth payload，不进入 polling 或 websocket URL", () => {
    createSocket({
      baseUrl: "https://blade.example.com",
      token: "secret-token",
      transports: ["polling", "websocket"],
    })

    const options = ioMock.mock.calls[0][1]
    expect(options.query).toBeUndefined()
    expect(options.auth).toEqual({ token: "secret-token" })
    expect(options.transports).toEqual(["polling", "websocket"])
  })

  it("重连时从 auth 回调取得最新凭据", () => {
    let token = "first-token"
    createSocket({ baseUrl: "https://blade.example.com", token: () => token })
    const auth = ioMock.mock.calls[0][1].auth as (cb: (payload: object) => void) => void

    let payload: object | undefined
    auth((value) => { payload = value })
    expect(payload).toEqual({ token: "first-token" })

    token = "next-token"
    auth((value) => { payload = value })
    expect(payload).toEqual({ token: "next-token" })
  })
})
