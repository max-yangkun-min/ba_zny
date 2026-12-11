// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { installEmbedDownloadToken, withEmbedDownloadToken } from "./embed-parent-token"

const ticket = "embed-ticket"
const origin = window.location.origin

function file(path: string): string {
  return withEmbedDownloadToken(`${origin}${path}`, ticket)
}

describe("withEmbedDownloadToken", () => {
  it("给会话文件、目录、图片音视频和封面补 token", () => {
    expect(file("/api/sessions/s1/files/report.docx")).toBe(
      `${origin}/api/sessions/s1/files/report.docx?token=${ticket}`,
    )
    expect(file("/api/sessions/s1/download-dir/docs")).toContain("token=embed-ticket")
    expect(file("/api/sessions/s1/files/clip.mp4")).toContain("token=embed-ticket")
    expect(file("/api/sessions/s1/files/photo.png")).toContain("token=embed-ticket")
    expect(file("/api/home/cases/case-1/cover")).toContain("token=embed-ticket")
    expect(file("/api/rooms/room-1/files/note.txt")).toContain("token=embed-ticket")
  })

  it("地址上已有 token 时不改写", () => {
    const href = `${origin}/api/sessions/s1/files/a.txt?token=already`
    expect(withEmbedDownloadToken(href, ticket)).toBe(href)
  })

  it("普通 JSON 和流地址不写票", () => {
    expect(file("/api/sessions")).toBe(`${origin}/api/sessions`)
    expect(file("/api/auth/me")).toBe(`${origin}/api/auth/me`)
    expect(file("/api/sessions/s1/browser/stream")).toBe(`${origin}/api/sessions/s1/browser/stream`)
    expect(file("/socket.io/")).toBe(`${origin}/socket.io/`)
  })

  it("没有票时不改地址", () => {
    const href = `${origin}/api/sessions/s1/files/a.txt`
    expect(withEmbedDownloadToken(href, "")).toBe(href)
  })

  it("只包一次生成函数", () => {
    const client = {
      buildAuthedUrl(path: string) {
        return `${origin}${path}`
      },
    }
    installEmbedDownloadToken(client)
    const wrapped = client.buildAuthedUrl
    installEmbedDownloadToken(client)
    expect(client.buildAuthedUrl).toBe(wrapped)
    expect(wrapped("/api/auth/me")).toBe(`${origin}/api/auth/me`)
  })
})
