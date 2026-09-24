import { render, waitFor } from "@testing-library/react"
import { describe, expect, it } from "vitest"
import { BladeProvider } from "../src/context"
import { ChatView } from "../src/components/ChatView"
import { makeFakeClient, makeTurn } from "./helpers"

/**
 * 智能体模式的兼容基线。
 *
 * 快照是在给聊天组件分层（拆出 ChatSurface、新增纯 LLM 模式）**之前**录的：
 * 不传 mode 时渲染出的 DOM 必须逐字节不变。接入方会拿 .blade-chat-* 类名写自己的
 * 样式，结构一动他们的页面就歪，而这类回归在单测里看不出来——所以在这里钉死。
 *
 * 快照变了就要停下来想清楚：是真的必须改，还是把改动挪进新模式里去。
 *
 * 已核可的改动（issue #2739，样式契约）：元素上多了 `blade-chat-*` 语义锚点与同名的
 * `part` 属性，输入框的发送/停止按钮外面套了一层 `.blade-chat-input-toolbar`
 * 容器——这些都不改元素层级与布局，只让接入方能选中它们。
 *
 * 已核可的改动（#3080）：`.blade-chat-input` 去掉 `border-t` 工具类，上边框改由 style.css
 * 读 `--blade-chat-input-top-border` 的那条规则给（外观不变，接入方覆盖这个变量才看得见）。
 */
describe("智能体模式的 DOM 兼容基线", () => {
  const turns = [
    makeTurn({ role: "user", blocks: [{ type: "text", content: "帮我写个季度报表" }] }),
    makeTurn({ role: "assistant", blocks: [{ type: "text", content: "好的，报表已经生成完毕。" }] }),
  ]

  it("默认（不传 mode）渲染结构保持不变", async () => {
    const client = makeFakeClient({ turns })
    const { container } = render(
      <BladeProvider client={client}>
        <ChatView sessionId="s1" />
      </BladeProvider>,
    )

    await waitFor(() => expect(container.textContent).toContain("报表已经生成完毕"))
    expect(container.innerHTML).toMatchSnapshot()
  })

  it("未登录的登录引导结构保持不变", () => {
    const client = makeFakeClient({ hasToken: false })
    const { container } = render(
      <BladeProvider client={client}>
        <ChatView sessionId="s1" />
      </BladeProvider>,
    )

    expect(container.innerHTML).toMatchSnapshot()
  })

  it("classNames / slots 的落点保持不变", async () => {
    const client = makeFakeClient({ turns })
    const { container } = render(
      <BladeProvider client={client}>
        <ChatView
          sessionId="s1"
          theme="dark"
          placeholder="说点什么"
          classNames={{ root: "my-root", banner: "my-banner", messageList: "my-list", chatInput: "my-input" }}
          slots={{ header: <div data-testid="h">头</div>, footer: <div data-testid="f">尾</div> }}
        />
      </BladeProvider>,
    )

    await waitFor(() => expect(container.textContent).toContain("报表已经生成完毕"))
    expect(container.innerHTML).toMatchSnapshot()
  })
})
