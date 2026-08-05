import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it, vi } from "vitest"

import {
  buildPreviewStartMessage,
  canRequestPreviewStart,
  PREVIEW_START_MESSAGE,
  PreviewNotReady,
  requestPreviewStart,
} from "../src/components/layout/AppDevPreviewPanel"

describe("软件工厂预览未就绪状态", () => {
  it("提供一键启动预览的操作", () => {
    const html = renderToStaticMarkup(
      <PreviewNotReady
        reason="智能体启动应用后会显示预览。"
        actionLabel="启动预览"
        onAction={() => undefined}
      />,
    )

    expect(html).toContain("页面预览未就绪")
    expect(html).toContain("启动预览")
    expect(html).not.toContain(' disabled=""')
  })

  it("智能体处理期间不渲染操作按钮", () => {
    const html = renderToStaticMarkup(
      <PreviewNotReady
        reason="正在启动。"
        actionLabel="启动预览"
        actionPending
        onAction={() => undefined}
      />,
    )

    // 这时候点也没用，聊天区已经在表达"正在处理"，不再放一个转圈的禁用按钮
    expect(html).not.toContain("<button")
    expect(html).not.toContain("启动预览")
    expect(html).toContain("页面预览未就绪")
  })

  it("按钮不可用但不是智能体处理中时，仍然显示并说明原因", () => {
    const html = renderToStaticMarkup(
      <PreviewNotReady
        reason="正在启动。"
        actionLabel="请先完成当前对话"
        actionDisabled
        onAction={() => undefined}
      />,
    )

    expect(html).toContain("请先完成当前对话")
    expect(html).toContain(' disabled=""')
  })

  it("通过当前会话发送固定的启动指令", () => {
    const send = vi.fn()

    requestPreviewStart("session-1", send)

    expect(send).toHaveBeenCalledWith("session-1", PREVIEW_START_MESSAGE, "executing")
    expect(PREVIEW_START_MESSAGE).toBe("启动预览服务")
  })

  it("作为项目首条消息时保留项目上下文", () => {
    expect(
      buildPreviewStartMessage(
        {
          id: 42,
          name: "巡检工单",
          description: "处理巡检异常",
        },
        true,
      ),
    ).toBe(
      "项目 ID：42\n项目名称：巡检工单\n项目描述：处理巡检异常\n\n启动预览服务",
    )
  })

  it("项目已有消息时只发送启动指令", () => {
    expect(
      buildPreviewStartMessage(
        {
          id: 42,
          name: "巡检工单",
          description: "处理巡检异常",
        },
        false,
      ),
    ).toBe(PREVIEW_START_MESSAGE)
  })

  it("等待用户回答时禁止将启动指令误作为答案提交", () => {
    expect(
      canRequestPreviewStart({
        status: "waiting_for_input",
        viewer_role: "owner",
      }),
    ).toBe(false)
  })

  it("实时状态优先于尚未刷新的会话查询结果", () => {
    expect(
      canRequestPreviewStart(
        {
          status: "completed",
          viewer_role: "owner",
        },
        "waiting_for_input",
      ),
    ).toBe(false)
  })

  it("REST 显示会话运行中时禁止重复启动", () => {
    expect(
      canRequestPreviewStart({
        status: "running",
        viewer_role: "owner",
      }),
    ).toBe(false)
  })

  it("实时状态显示会话运行中时禁止重复启动", () => {
    expect(
      canRequestPreviewStart(
        {
          status: "completed",
          viewer_role: "owner",
        },
        "running",
      ),
    ).toBe(false)
  })

  it("只读会话不能启动预览", () => {
    expect(
      canRequestPreviewStart({
        status: "completed",
        viewer_role: "viewer",
      }),
    ).toBe(false)
  })

  it("本地标记为只读的工作会话不能启动预览", () => {
    expect(
      canRequestPreviewStart(
        {
          status: "completed",
          viewer_role: "owner",
        },
        "completed",
        "viewer",
      ),
    ).toBe(false)
  })

  it("当前会话可操作时允许启动预览", () => {
    expect(
      canRequestPreviewStart({
        status: "completed",
        viewer_role: "owner",
      }),
    ).toBe(true)
  })
})
