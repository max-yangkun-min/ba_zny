import {
  EMPTY_SESSION_QUEUE,
  type QueuedMessage,
  type SessionQueueSnapshot,
} from "@blade-hq/agent-client/internal"
import { fireEvent, render, screen, within, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  SessionQueuePanel,
  isQueuePanelVisible,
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

  it("按快照顺序展示条目", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const third = makeItem({ content: "第三条" })
    renderPanel({ snapshot: makeSnapshot([first, second, third]) })

    // 常驻的「待执行 · N」标题行去掉了：条数与顺序看列表本身。
    const rows = screen.getAllByRole("listitem")
    expect(rows).toHaveLength(3)
    expect(rows.map((row) => row.textContent)).toEqual([
      expect.stringContaining("第一条"),
      expect.stringContaining("第二条"),
      expect.stringContaining("第三条"),
    ])
  })

  it("拖动整行调整顺序：落到哪一条上就排到它的位置", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const props = renderPanel({ snapshot: makeSnapshot([first, second]) })

    const rows = screen.getAllByRole("listitem")
    fireEvent.dragStart(rows[1])
    fireEvent.dragOver(rows[0])
    fireEvent.drop(rows[0])

    // 第二条拖到第一条的位置：提交完整 pending 顺序，第一条顺延。
    expect(props.onReorder).toHaveBeenCalledWith([second.id, first.id])
  })

  it("拖到某一条的下半就插到它后面（跟插入线说的是同一件事）", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const props = renderPanel({ snapshot: makeSnapshot([first, second]) })

    const rows = screen.getAllByRole("listitem")
    fireEvent.dragStart(rows[0])
    // jsdom 里 getBoundingClientRect 全是 0：clientY 落在中位线（0）之下即「下半」。
    // 用 MouseEvent 派发 dragover：jsdom 没有 DragEvent，构造器拿不到 clientY。
    fireEvent(rows[1], new MouseEvent("dragover", { clientY: 1, bubbles: true, cancelable: true }))
    fireEvent.drop(rows[1])

    expect(props.onReorder).toHaveBeenCalledWith([second.id, first.id])
  })

  it("顺序调整交给调用方：键盘 Alt+上/下 提交，两端不发请求", () => {
    const first = makeItem({ content: "第一条" })
    const second = makeItem({ content: "第二条" })
    const onMove = vi.fn()
    renderPanel({ snapshot: makeSnapshot([first, second]), onMove })

    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 2 条的顺序/ }), {
      key: "ArrowUp",
      altKey: true,
    })
    expect(onMove).toHaveBeenCalledWith(second, -1)

    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 1 条的顺序/ }), {
      key: "ArrowDown",
      altKey: true,
    })
    expect(onMove).toHaveBeenCalledWith(first, 1)

    // 两端没有可换的位置：不按上下箭头，也照样不提交请求。
    onMove.mockClear()
    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 1 条的顺序/ }), {
      key: "ArrowUp",
      altKey: true,
    })
    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 2 条的顺序/ }), {
      key: "ArrowDown",
      altKey: true,
    })
    fireEvent.keyDown(screen.getByRole("button", { name: /调整第 1 条的顺序/ }), { key: "ArrowUp" })
    expect(onMove).not.toHaveBeenCalled()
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
    for (const label of [
      /调整第 1 条的顺序/,
      "编辑第 1 条",
      "删除第 1 条",
      "立刻发送第 1 条",
    ]) {
      expect((within(row).getByRole<HTMLButtonElement>("button", { name: label })).disabled).toBe(true)
    }
    expect(screen.getByText("等待接收")).toBeTruthy()
  })

  it("没有运行任务时「立刻发送」禁用", () => {
    const item = makeItem({ content: "补充这条" })
    const props = renderPanel({ snapshot: makeSnapshot([item]), canDeliver: false })

    const button = screen.getByRole<HTMLButtonElement>("button", { name: "立刻发送第 1 条" })
    expect(button.disabled).toBe(true)
    fireEvent.click(button)
    expect(props.onDeliver).not.toHaveBeenCalled()
  })

  it("有运行任务时「立刻发送」把条目交给调用方", () => {
    const item = makeItem({ content: "补充这条" })
    const props = renderPanel({ snapshot: makeSnapshot([item]), canDeliver: true })

    fireEvent.click(screen.getByRole("button", { name: "立刻发送第 1 条" }))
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

describe("SessionQueuePanel 与输入框对齐", () => {
  it("默认宽度跟 SDK 输入框一致，且两侧缩进一样", () => {
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )

    // 内容宽度兜底跟 SDK 输入框的 max-w-[748px] 一致；外层左右留白由
    // .blade-chat-queue 的 --blade-chat-queue-gutter 给（默认跟随输入框用的
    // --blade-chat-gutter）——两边各自 mx-auto 居中，padding 不同的话即使
    // max-width 相同也会整体错开。
    const section = container.querySelector("section")
    expect(section?.className).toContain("blade-chat-queue")
    const wrapper = section?.querySelector("div")
    expect(wrapper?.className).toContain("mx-auto")
    expect(wrapper?.className).toContain("max-w-[748px]")
  })

  it("调用方传入宽度时以传入值为准，不再写死 748", () => {
    // 内置 Web 的输入框默认 max-w-3xl、软件工厂覆盖成 max-w-[748px]!，
    // 队列跟着同一个来源走，才不会只有一种布局对得上。
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
        contentWidthClassName="max-w-3xl"
      />,
    )

    const wrapper = container.querySelector("section > div")
    expect(wrapper?.className).toContain("max-w-3xl")
    expect(wrapper?.className).not.toContain("max-w-[748px]")
  })

  it("卡片上两角圆、下两角方：下缘贴着输入框，不留尖角", () => {
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )

    const card = container.querySelector("ul")
    // rounded-t-[22px] 只圆上两角，下两角是直角：它压在输入框上，若下角也圆
    // 就会在接缝处露出两个尖角。
    expect(card?.className).toContain("rounded-t-[22px]")
    expect(card?.className).not.toContain("rounded-[22px]")
  })
})

describe("isQueuePanelVisible", () => {
  const empty = { ...EMPTY_SESSION_QUEUE, session_id: "s1", revision: 1, items: [] }

  it("有条目、被暂停、有提示时都算占位", () => {
    expect(isQueuePanelVisible(empty, null)).toBe(false)
    expect(isQueuePanelVisible({ ...empty, items: [makeItem()] }, null)).toBe(true)
    expect(isQueuePanelVisible({ ...empty, paused: true }, null)).toBe(true)
    expect(isQueuePanelVisible(empty, "该消息已开始执行")).toBe(true)
  })

  it("显式传入编辑态时也算占位", () => {
    expect(isQueuePanelVisible(empty, null, true)).toBe(true)
  })
})

describe("队列与输入框的接缝", () => {
  it("队列外层留白不写死，交给 gutter 变量决定", () => {
    // 两边各自 mx-auto 居中，外层 padding 不同的话即使 max-width 相同也会整体
    // 错开。留白必须交给 CSS 变量（SDK 用 --blade-chat-gutter、内置 Web 覆盖成
    // px-5 那份），所以这里钉的是"组件不写死左右 padding"这个可观测结果——
    // 一旦有人往 section 上加 px-* 或内联 padding，宿主的覆盖就会被盖掉，
    // 这条会失败。JSdom 不解析 style.css 的自定义属性，所以真正的"居中是否对齐"
    // 只能在浏览器里量（本次已用计算样式实测 12px 对称缩进）。
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )

    const section = container.querySelector("section")
    expect(section?.className).toContain("blade-chat-queue")
    expect(section?.className).not.toMatch(/\bpx-\d/)
    expect(section?.className).not.toMatch(/\bp-[0-9\[]/)
    // 上下留白是面板自己的（pt-2），左右交给变量；都写死就没法对齐。
    expect(section?.className).toContain("pt-2")
    expect(section?.getAttribute("style")).toBeNull()
  })
})

describe("SessionQueuePanel 占位上报", () => {
  it("面板占位时上报 true，空队列上报 false", () => {
    // 宿主靠这个回调决定输入框上两角要不要改直角。面板自己有本地 editing
    // 状态，宿主复刻不出来，所以必须由面板上报。
    const onVisibleChange = vi.fn()
    const { unmount } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onVisibleChange={onVisibleChange}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )
    expect(onVisibleChange).toHaveBeenCalledWith(true)
    unmount()
    // 卸载时必须上报 false，否则宿主会一直以为面板还在占位、输入框缺角。
    expect(onVisibleChange).toHaveBeenLastCalledWith(false)
  })

  it("中间夹着内容时面板下两角也圆起来", () => {
    // 面板下两角的直角是"被下面的输入框接住"的表示。中间夹着别的内容时
    // （MCP 暂存、内置 Web 的 banner）两者并不相接，露出直角看起来像被削掉一角。
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        mergesWithInputBelow={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )
    const list = container.querySelector("ul")
    expect(list?.className ?? "").toContain("rounded-b-[22px]")
  })

  it("紧贴输入框时下两角保持直角", () => {
    const { container } = render(
      <SessionQueuePanel
        snapshot={makeSnapshot([makeItem()])}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )
    const list = container.querySelector("ul")
    expect(list?.className ?? "").toContain("rounded-t-[22px]")
    expect(list?.className ?? "").not.toContain("rounded-b-[22px]")
  })

  it("空队列不占位时上报 false", () => {
    const onVisibleChange = vi.fn()
    render(
      <SessionQueuePanel
        snapshot={EMPTY_SESSION_QUEUE}
        canDeliver={false}
        onVisibleChange={onVisibleChange}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
      />,
    )
    expect(onVisibleChange).toHaveBeenCalledWith(false)
    expect(onVisibleChange).not.toHaveBeenCalledWith(true)
  })
})

describe("SessionQueuePanel 占位上报", () => {
  it("面板占位时上报 true，卸载时回到 false", () => {
    // 宿主靠这个回调决定输入框上两角要不要改成直角。面板自己有本地 editing
    // 状态，宿主复刻不出来，所以必须由面板上报。
    const onVisibleChange = vi.fn()
    const { unmount } = render(<SessionQueuePanel
      snapshot={makeSnapshot([makeItem()])}
      canDeliver={false}
      onResume={vi.fn()}
      onCancel={vi.fn()}
      onEdit={vi.fn()}
      onMove={vi.fn()}
      onReorder={vi.fn()}
      onDeliver={vi.fn()}
      onVisibleChange={onVisibleChange}
    />)
    expect(onVisibleChange).toHaveBeenCalledWith(true)
    unmount()
    // 卸载时必须上报 false，否则宿主会一直以为面板还占着位、输入框缺角。
    expect(onVisibleChange).toHaveBeenLastCalledWith(false)
  })

  it("空队列不占位时上报 false", () => {
    const onVisibleChange = vi.fn()
    renderPanel({ snapshot: EMPTY_SESSION_QUEUE, onVisibleChange })
    expect(onVisibleChange).toHaveBeenCalledWith(false)
    expect(onVisibleChange).not.toHaveBeenCalledWith(true)
  })

  it("宿主传内联箭头回调时重渲不会先报 false 再报 true", () => {
    // 内联回调每次渲染都是新引用。如果上报 effect 直接依赖回调，每次重渲都会
    // 先跑清理（false）再跑主体（true）；宿主把状态存进 React state，输入框
    // 上两角就会一闪一闪。
    const calls: boolean[] = []
    const snapshot = makeSnapshot([makeItem()])
    const { rerender } = render(
      <SessionQueuePanel
        snapshot={snapshot}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
        onVisibleChange={(v) => calls.push(v)}
      />,
    )
    rerender(
      <SessionQueuePanel
        snapshot={snapshot}
        canDeliver={false}
        onResume={vi.fn()}
        onCancel={vi.fn()}
        onEdit={vi.fn()}
        onMove={vi.fn()}
        onReorder={vi.fn()}
        onDeliver={vi.fn()}
        onVisibleChange={(v) => calls.push(v)}
      />,
    )
    // visible 没变就不该再上报，更不该出现 false。
    expect(calls).toEqual([true])
  })
})
