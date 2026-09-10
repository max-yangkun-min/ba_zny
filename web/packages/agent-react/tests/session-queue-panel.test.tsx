import {
  EMPTY_SESSION_QUEUE,
  type QueuedMessage,
  type SessionQueueSnapshot,
} from "@blade-hq/agent-client"
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  SessionQueuePanel,
  type SessionQueuePanelProps,
} from "../src/components/SessionQueuePanel"

let sequence = 0

function makeItem(overrides: Partial<QueuedMessage> = {}): QueuedMessage {
  sequence += 1
  return {
    id: `item-${sequence}`,
    content: `消息 ${sequence}`,
    position: sequence,
    version: 1,
    status: "pending",
    created_at: "2026-09-10T00:00:00Z",
    updated_at: "2026-09-10T00:00:00Z",
    ...overrides,
  }
}

function makeSnapshot(
  items: QueuedMessage[],
  overrides: Partial<SessionQueueSnapshot> = {},
): SessionQueueSnapshot {
  return { ...EMPTY_SESSION_QUEUE, session_id: "s1", revision: 3, items, ...overrides }
}

function renderPanel(overrides: Partial<SessionQueuePanelProps> = {}): SessionQueuePanelProps {
  const props: SessionQueuePanelProps = {
    snapshot: EMPTY_SESSION_QUEUE,
    canDeliver: false,
    onResume: vi.fn(),
    onCancel: vi.fn(),
    onEdit: vi.fn(),
    onMove: vi.fn(),
    onReorder: vi.fn(),
    onDeliver: vi.fn(),
    ...overrides,
  }
  render(<SessionQueuePanel {...props} />)
  return props
}

describe("SessionQueuePanel", () => {
  it("空队列且未暂停时整块不渲染", () => {
    const { container } = render(
      <SessionQueuePanel
        snapshot={EMPTY_SESSION_QUEUE}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )

    expect(container.innerHTML).toBe("")
  })

  it("按快照顺序展示条目与数量", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const third = makeItem({ content: "第三条" })
    renderPanel({ snapshot: makeSnapshot([first, second, third]) })

    expect(screen.getByText("待执行 · 3")).toBeTruthy()
    const rows = screen.getAllByRole("listitem")
    expect(rows).toHaveLength(3)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("第一条"),
      expect.stringContaining("第二条"),
      expect.stringContaining("第三条"),
    ])
  })

  it("上移/下移把条目和方向交给调用方，边界方向禁用", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const props = renderPanel({ snapshot: makeSnapshot([first, second]) })

    fireEvent.click(screen.getByRole("button", { name: "上移第 2 条" }))
    expect(props.onMove).toHaveBeenCalledWith(second, -1)

    fireEvent.click(screen.getByRole("button", { name: "下移第 1 条" }))
    expect(props.onMove).toHaveBeenCalledWith(first, 1)

    expect((screen.getByRole<HTMLButtonElement>("button", { name: "上移第 1 条" })).disabled).toBe(true)
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "下移第 2 条" })).disabled).toBe(true)
  })

  it("删除把条目交给调用方", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const props = renderPanel({ snapshot: makeSnapshot([first, second]) })

    fireEvent.click(screen.getByRole("button", { name: "删除第 2 条" }))
    expect(props.onCancel).toHaveBeenCalledWith(second)
  })

  it("暂停时展示原因与「继续执行」并回调", () => {
    const item = makeItem({ content: "等一会儿" })
    const props = renderPanel({
      snapshot: makeSnapshot([item], { paused: true, pause_reason: "run_failed" }),
    })

    expect(screen.getByText("任务异常已暂停")).toBeTruthy()
    fireEvent.click(screen.getByRole("button", { name: "继续执行" }))
    expect(props.onResume).toHaveBeenCalledTimes(1)
  })

  it("delivering 条目的操作全部禁用", () => {
    const delivering = makeItem({ content: "等待接收的", status: "delivering" })
    renderPanel({
      snapshot: makeSnapshot([delivering]),
      canDeliver: true,
      pendingItemId: null,
    })

    const row = screen.getByRole("listitem")
    for (const label of ["上移第 1 条", "下移第 1 条", "编辑第 1 条", "删除第 1 条", "立即补充第 1 条"]) {
      expect((within(row).getByRole<HTMLButtonElement>("button", { name: label })).disabled).toBe(true)
    }
    expect(screen.getByText("等待接收")).toBeTruthy()
  })

  it("没有运行任务时「立即补充」禁用", () => {
    const item = makeItem({ content: "补充这条" })
    const props = renderPanel({ snapshot: makeSnapshot([item]), canDeliver: false })

    const button = screen.getByRole<HTMLButtonElement>("button", { name: "立即补充第 1 条" })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(props.onDeliver).not.toHaveBeenCalled()
  })

  it("有运行任务时「立即补充」把条目交给调用方", () => {
    const item = makeItem({ content: "补充这条" })
    const props = renderPanel({ snapshot: makeSnapshot([item]), canDeliver: true })

    fireEvent.click(screen.getByRole("button", { name: "立即补充第 1 条" }))
    expect(props.onDeliver).toHaveBeenCalledWith(item)
  })

  it("正在等服务端确认的条目禁用操作", () => {
    const item = makeItem({ content: "提交中" })
    renderPanel({ snapshot: makeSnapshot([item]), pendingItemId: item.id })

    expect((screen.getByRole<HTMLButtonElement>("button", { name: "删除第 1 条" })).disabled).toBe(true)
    expect((screen.getByRole<HTMLButtonElement>("button", { name: "编辑第 1 条" })).disabled).toBe(true)
    expect(screen.getByText("处理中")).toBeTruthy()
  })

  it("编辑原地展开，只有保存确认成功才收起", async () => {
    const item = makeItem({ content: "改之前" })
    let confirm!: (accepted: boolean) => void
    const onEdit = vi.fn(() => new Promise<boolean>((resolve) => { confirm = resolve }))
    const base: SessionQueuePanelProps = {
      snapshot: makeSnapshot([item]),
      canDeliver: false,
      onResume: vi.fn(),
      onCancel: vi.fn(),
      onEdit,
      onMove: vi.fn(),
      onReorder: vi.fn(),
      onDeliver: vi.fn(),
    }
    const { rerender } = render(<SessionQueuePanel {...base} />)

    fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条" }))
    const editor = screen.getByLabelText<HTMLTextAreaElement>("编辑第 1 条消息")
    expect(editor.value).toBe("改之前")

    fireEvent.change(editor, { target: { value: "改之后" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))

    expect(onEdit).toHaveBeenCalledWith(item, "改之后")
    // 快照没变（服务端还没确认，或保存冲突）：编辑器保持打开，用户刚写的正文不丢。
    expect(screen.getByLabelText<HTMLTextAreaElement>("编辑第 1 条消息").value).toBe("改之后")

    // 快照更新不代表本次保存成功；收到命令成功回执后才可以清掉草稿。
    rerender(
      <SessionQueuePanel
        {...base}
        snapshot={makeSnapshot([{ ...item, version: item.version + 1, content: "改之后" }])}
      />,
    )
    expect(screen.getByLabelText<HTMLTextAreaElement>("保留的修改内容").value).toBe("改之后")
    confirm(true)
    await waitFor(() => expect(screen.queryByLabelText("保留的修改内容")).toBeNull())
    expect(screen.queryByLabelText("编辑第 1 条消息")).toBeNull()
  })

  it("条目已被取走且队列为空时仍保留修改正文", () => {
    const item = makeItem({ content: "改之前" })
    const base: SessionQueuePanelProps = {
      snapshot: makeSnapshot([item]),
      canDeliver: false,
      onResume: vi.fn(),
      onCancel: vi.fn(),
      onEdit: vi.fn(),
      onMove: vi.fn(),
      onReorder: vi.fn(),
      onDeliver: vi.fn(),
    }
    const { rerender } = render(<SessionQueuePanel {...base} />)

    fireEvent.click(screen.getByRole("button", { name: "编辑第 1 条" }))
    fireEvent.change(screen.getByLabelText("编辑第 1 条消息"), { target: { value: "不能丢的修改" } })
    rerender(
      <SessionQueuePanel
        {...base}
        snapshot={makeSnapshot([])}
      />,
    )

    expect(screen.queryByLabelText("编辑第 1 条消息")).toBeNull()
    expect(screen.getByLabelText<HTMLTextAreaElement>("保留的修改内容").value).toBe("不能丢的修改")
  })

  it("冲突提示即使队列为空也要展示", () => {
    renderPanel({ snapshot: EMPTY_SESSION_QUEUE, notice: "该消息已开始执行" })

    expect(screen.getByText("该消息已开始执行")).toBeTruthy()
  })

  it("超过三条可折叠，折叠后仍显示数量与第一条", () => {
    const items = [
      makeItem({ content: "第一条" }),
      makeItem({ content: "第二条" }),
      makeItem({ content: "第三条" }),
      makeItem({ content: "第四条" }),
    ]
    renderPanel({ snapshot: makeSnapshot(items) })

    expect(screen.getAllByRole("listitem")).toHaveLength(4)
    fireEvent.click(screen.getByRole("button", { name: /折叠/ }))

    expect(screen.getByText("待执行 · 4")).toBeTruthy()
    const rows = screen.getAllByRole("listitem")
    expect(rows).toHaveLength(1)
    expect(rows[0].textContent).toContain("第一条")
  })
})
