import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { ChatView } from "../src/components/ChatView"
import { LlmChat } from "../src/components/LlmChat"

/** 把若干段字符串做成 SSE 响应；分片边界由调用方决定，用来验跨片解析。 */
function sse(chunks: string[]): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
}

/** 一条只有文本的标准回复。 */
function textReply(text: string): string[] {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    "data: [DONE]\n\n",
  ]
}

const input = () => screen.getByPlaceholderText(/输入|问/)
const sendButton = () => screen.getByRole("button", { name: /发送/ })

function ask(text: string) {
  fireEvent.change(input(), { target: { value: text } })
  fireEvent.click(sendButton())
}

async function expandLatestExecutionProcess() {
  const summaries = await screen.findAllByTestId("assistant-execution-summary")
  const summary = summaries[summaries.length - 1]
  if (summary.getAttribute("aria-expanded") !== "true") fireEvent.click(summary)
}

const base = { baseURL: "/api/llm", model: "test-model" }

describe("LlmChat（标准 OpenAI 协议）", () => {
  it("不需要 BladeProvider，也不出现登录引导", () => {
    render(<LlmChat {...base} />)

    expect(screen.queryByText("需要登录后使用")).toBeNull()
    expect(input()).toBeTruthy()
  })

  it("按 OpenAI 请求体发出，并把 delta 拼成回答", async () => {
    const fetchImpl = vi.fn(async () => sse(textReply("你好，我是助手")))
    render(<LlmChat {...base} system="你是客服" fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("你好，我是助手")).toBeTruthy())
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/llm/chat/completions")
    expect(JSON.parse(String(init.body))).toEqual({
      model: "test-model",
      stream: true,
      messages: [
        { role: "system", content: "你是客服" },
        { role: "user", content: "在吗" },
      ],
    })
  })

  it("一个事件横跨两个网络分片也能正确拼出来", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "李航一共" } }] })}\n\n`,
        // 故意从 JSON 中间劈开
        'data: {"choices":[{"delta":{"content":"下了 2',
        '8500 元"}}]}\n\ndata: [DONE]\n\n',
      ]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("多少钱")

    await waitFor(() => expect(screen.getByText("李航一共下了 28500 元")).toBeTruthy())
  })

  it("默认不带 Authorization；传了 apiKey 才带", async () => {
    const noKey = vi.fn(async () => sse(textReply("ok")))
    const { unmount } = render(<LlmChat {...base} fetchImpl={noKey as unknown as typeof fetch} />)
    ask("一")
    await waitFor(() => expect(noKey).toHaveBeenCalled())
    const headersWithoutKey = (noKey.mock.calls[0] as unknown as [string, RequestInit])[1]
      .headers as Record<string, string>
    expect(headersWithoutKey.Authorization).toBeUndefined()
    unmount()

    const withKey = vi.fn(async () => sse(textReply("ok")))
    render(<LlmChat {...base} apiKey="sk-test" fetchImpl={withKey as unknown as typeof fetch} />)
    ask("二")
    await waitFor(() => expect(withKey).toHaveBeenCalled())
    const headers = (withKey.mock.calls[0] as unknown as [string, RequestInit])[1]
      .headers as Record<string, string>
    expect(headers.Authorization).toBe("Bearer sk-test")
  })

  it("工具调用走标准多轮：执行后把结果回喂，再拿最终回答", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        sse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "call_1", function: { name: "query_orders", arguments: '{"owner":' } },
                  ],
                },
              },
            ],
          })}\n\n`,
          `data: ${JSON.stringify({
            choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"李航"}' } }] } }],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      )
      .mockResolvedValueOnce(sse(textReply("李航一共 28500 元")))
    const onToolCall = vi.fn(async () => ({ total: 28500 }))

    render(
      <LlmChat
        {...base}
        tools={[{ type: "function", function: { name: "query_orders" } }]}
        onToolCall={onToolCall}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("李航一共下了多少钱")

    await waitFor(() => expect(screen.getByText("李航一共 28500 元")).toBeTruthy())
    // 参数是分片拼起来的
    expect(onToolCall).toHaveBeenCalledWith({
      id: "call_1",
      name: "query_orders",
      arguments: '{"owner":"李航"}',
    })
    // 第二轮请求体里带回了标准的 tool 消息
    const second = (fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1]
    expect(JSON.parse(String(second.body)).messages).toEqual([
      { role: "user", content: "李航一共下了多少钱" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "query_orders", arguments: '{"owner":"李航"}' } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: '{"total":28500}' },
    ])
    // 执行过程里出现这一次工具调用的工具行（与智能体模式同一套工具卡）。
    await expandLatestExecutionProcess()
    await waitFor(() => expect(document.querySelectorAll('[part="tool-row"]').length).toBe(1))
  })

  it("工具执行轮次显示从请求开始计算的耗时", async () => {
    let now = 1_000
    const dateNow = vi.spyOn(Date, "now").mockImplementation(() => now)
    try {
      const fetchImpl = vi
        .fn()
        .mockResolvedValueOnce(
          sse([
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "timed-call-1",
                        function: { name: "query_orders", arguments: "{}" },
                      },
                    ],
                  },
                },
              ],
            })}\n\n`,
            "data: [DONE]\n\n",
          ]),
        )
        .mockResolvedValueOnce(sse(textReply("查询完成")))
      const onToolCall = vi.fn(async () => {
        now = 7_000
        return { total: 1 }
      })

      render(
        <LlmChat
          {...base}
          tools={[{ type: "function", function: { name: "query_orders" } }]}
          onToolCall={onToolCall}
          fetchImpl={fetchImpl as unknown as typeof fetch}
        />,
      )
      ask("查询订单")

      await waitFor(() => expect(screen.getByText("查询完成")).toBeTruthy())
      expect(screen.getByText("执行完成 6秒")).toBeTruthy()
    } finally {
      dateNow.mockRestore()
    }
  })

  it("工具成功但最终模型请求失败时给出错误原因，回合摘要不报失败", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        sse([
          `data: ${JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "final-request-failure-call-1",
                      function: { name: "query_orders", arguments: "{}" },
                    },
                  ],
                },
              },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      )
      .mockRejectedValueOnce(new Error("最终请求断开"))

    render(
      <LlmChat
        {...base}
        tools={[{ type: "function", function: { name: "query_orders" } }]}
        onToolCall={async () => ({ total: 1 })}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("查询订单")

    await waitFor(() => expect(screen.getByText(/最终请求断开/)).toBeTruthy())
    expect(screen.getByTestId("assistant-execution-summary").textContent).toContain("执行完成")
    await waitFor(() =>
      expect(screen.getByTestId("assistant-execution-summary").getAttribute("aria-expanded")).toBe(
        "true",
      ),
    )
  })

  it("工具轮数到顶就停下，不无限循环", async () => {
    const toolRound = () =>
      sse([
        `data: ${JSON.stringify({
          choices: [
            { delta: { tool_calls: [{ index: 0, id: "c", function: { name: "loop", arguments: "{}" } }] } },
          ],
        })}\n\n`,
        "data: [DONE]\n\n",
      ])
    const fetchImpl = vi.fn(async () => toolRound())

    render(
      <LlmChat
        {...base}
        maxToolRounds={2}
        tools={[{ type: "function", function: { name: "loop" } }]}
        onToolCall={async () => ({})}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("绕圈")

    await waitFor(() => expect(screen.getByText(/超过 2 轮/)).toBeTruthy())
    expect(fetchImpl).toHaveBeenCalledTimes(3) // 第 0、1、2 轮，然后停
  })

  it("工具执行抛错时把原因回喂给模型，不直接崩掉", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        sse([
          `data: ${JSON.stringify({
            choices: [
              { delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "boom", arguments: "{}" } }] } },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      )
      .mockResolvedValueOnce(sse(textReply("查不到，换个方式")))

    render(
      <LlmChat
        {...base}
        tools={[{ type: "function", function: { name: "boom" } }]}
        onToolCall={async () => {
          throw new Error("订单服务连不上")
        }}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("查一下")

    await waitFor(() => expect(screen.getByText("查不到，换个方式")).toBeTruthy())
    const second = (fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1]
    expect(String(second.body)).toContain("订单服务连不上")
  })

  it("HTTP 报错时显示可读原因", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "invalid api key" } }), { status: 401 }),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText(/401.*invalid api key/)).toBeTruthy())
  })

  it("流里带 error 时也显示原因", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([`data: ${JSON.stringify({ error: { message: "上游超时" } })}\n\n`]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("上游超时")).toBeTruthy())
  })

  it("按 historyTurns 截断历史", async () => {
    const fetchImpl = vi.fn(async () => sse(textReply("嗯")))
    render(<LlmChat {...base} historyTurns={1} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("第一句")
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    ask("第二句")
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))

    const second = (fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1]
    // 只留最近 1 轮：上一轮的问答被丢掉
    expect(JSON.parse(String(second.body)).messages).toEqual([
      { role: "user", content: "第二句" },
    ])
  })

  it("onReady 交出的句柄能把文本塞进输入框", async () => {
    let handle: { insertText: (t: string) => void } | null = null
    render(
      <LlmChat
        {...base}
        onReady={(h) => {
          handle = h
        }}
      />,
    )

    await waitFor(() => expect(handle).not.toBeNull())
    act(() => handle?.insertText("订单 SO-1024"))

    await waitFor(() => expect((input() as HTMLTextAreaElement).value).toBe("订单 SO-1024"))
  })
})

describe("ChatView 的分流", () => {
  it("mode=llm 时挂 LlmChat，不需要 BladeProvider", async () => {
    const fetchImpl = vi.fn(async () => sse(textReply("我是纯 LLM")))
    render(<ChatView mode="llm" llm={{ ...base, fetchImpl: fetchImpl as unknown as typeof fetch }} />)

    ask("你是谁")

    await waitFor(() => expect(screen.getByText("我是纯 LLM")).toBeTruthy())
  })

  it("mode=llm 但没给 llm 配置时，报错说清楚缺什么", () => {
    // 这是接入方写错的场景，要一眼看懂，不能是 undefined 报错
    expect(() => render(<ChatView mode="llm" />)).toThrow(/需要同时传 llm/)
  })
})

describe("高级设置：自定义模型服务地址", () => {
  it("不传 advanced 时一个节点都不渲染", () => {
    render(<LlmChat {...base} />)

    expect(screen.queryByText("高级设置")).toBeNull()
  })

  it("改了地址之后，请求打到用户填的地址", async () => {
    localStorage.clear()
    const fetchImpl = vi.fn(async () => sse(textReply("换地址也能答")))
    render(<LlmChat {...base} advanced fetchImpl={fetchImpl as unknown as typeof fetch} />)

    fireEvent.click(screen.getByText("高级设置"))
    fireEvent.change(screen.getByPlaceholderText("/api/llm"), {
      target: { value: "http://192.168.1.9:31000/v1" },
    })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    ask("在吗")

    await waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("http://192.168.1.9:31000/v1/chat/completions")
    // 自定义过要看得出来，否则用户不知道现在连的不是默认服务
    expect(screen.getByText("（已自定义）")).toBeTruthy()
  })

  it("恢复默认后回到调用方传的地址", async () => {
    localStorage.clear()
    const fetchImpl = vi.fn(async () => sse(textReply("回默认")))
    render(<LlmChat {...base} advanced fetchImpl={fetchImpl as unknown as typeof fetch} />)

    fireEvent.click(screen.getByText("高级设置"))
    fireEvent.change(screen.getByPlaceholderText("/api/llm"), { target: { value: "http://other/v1" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    fireEvent.click(screen.getByText("高级设置"))
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }))
    ask("在吗")

    await waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("/api/llm/chat/completions")
  })

  it("默认记住用户的选择，重新挂载还在", async () => {
    localStorage.clear()
    const { unmount } = render(<LlmChat {...base} advanced />)
    fireEvent.click(screen.getByText("高级设置"))
    fireEvent.change(screen.getByPlaceholderText("/api/llm"), { target: { value: "http://kept/v1" } })
    fireEvent.click(screen.getByRole("button", { name: "保存" }))
    unmount()

    const fetchImpl = vi.fn(async () => sse(textReply("记住了")))
    render(<LlmChat {...base} advanced fetchImpl={fetchImpl as unknown as typeof fetch} />)
    ask("在吗")

    await waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    const [url] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("http://kept/v1/chat/completions")
  })

  it("密钥字段默认不出现，显式打开才有", () => {
    localStorage.clear()
    const { unmount } = render(<LlmChat {...base} advanced />)
    fireEvent.click(screen.getByText("高级设置"))
    expect(screen.queryByText("密钥")).toBeNull()
    unmount()

    render(<LlmChat {...base} advanced={{ apiKey: true, storage: "memory" }} />)
    fireEvent.click(screen.getByText("高级设置"))
    expect(screen.getByText("密钥")).toBeTruthy()
    expect(screen.getByText(/密钥会存在这台浏览器里/)).toBeTruthy()
  })
})

describe("连不上模型服务", () => {
  it("出错时带上地址，不要只说 Failed to fetch", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new TypeError("Failed to fetch")
    })
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    // 地址填错是最常见的故障，界面必须说清是哪台服务
    await waitFor(() => expect(screen.getByText(/连不上模型服务 \/api\/llm\/chat\/completions/)).toBeTruthy())
  })
})

describe("流里的工具调用分片", () => {
  it("累积后没有函数名的分片直接丢掉，不去调 onToolCall", async () => {
    // 真实网关会发这种只有 arguments 的分片；把它当成一次调用，宿主只能抛"没有这个函数"
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: "" } }] } }],
        })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "我直接回答" } }] })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    )
    const onToolCall = vi.fn(async () => ({}))

    render(
      <LlmChat
        {...base}
        tools={[{ type: "function", function: { name: "query_orders" } }]}
        onToolCall={onToolCall}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("在吗")

    await waitFor(() => expect(screen.getByText("我直接回答")).toBeTruthy())
    expect(onToolCall).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe("异常流与收尾（来自 #1670 review）", () => {
  it("SSE 用 CRLF 分隔也能解析", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "CRLF 也行" } }] })}\r\n\r\n`,
        "data: [DONE]\r\n\r\n",
      ]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("CRLF 也行")).toBeTruthy())
  })

  it("声明了 tools 却没有执行入口时，补上 tool 回复，历史不会缺一半", async () => {
    // 留下没人应答的 tool_calls，下一轮请求会被严格的 OpenAI 兼容服务直接 400
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        sse([
          `data: ${JSON.stringify({
            choices: [
              { delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "x", arguments: "{}" } }] } },
            ],
          })}\n\n`,
          "data: [DONE]\n\n",
        ]),
      )
      .mockResolvedValueOnce(sse(textReply("第二轮")))

    render(
      <LlmChat {...base} tools={[{ type: "function", function: { name: "x" } }]} fetchImpl={fetchImpl as unknown as typeof fetch} />,
    )
    ask("一")
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1))
    ask("二")
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2))

    const body = JSON.parse(String((fetchImpl.mock.calls[1] as unknown as [string, RequestInit])[1].body))
    const roles = body.messages.map((m: { role: string }) => m.role)
    // assistant 的 tool_calls 后面必须紧跟 tool 回复
    expect(roles).toEqual(["user", "assistant", "tool", "user"])
  })

  it("轮数到顶时也补上 tool 回复", async () => {
    const toolRound = () =>
      sse([
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "c", function: { name: "loop", arguments: "{}" } }] } }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ])
    const fetchImpl = vi.fn(async () => toolRound())
    render(
      <LlmChat
        {...base}
        maxToolRounds={1}
        tools={[{ type: "function", function: { name: "loop" } }]}
        onToolCall={async () => ({})}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("绕圈")

    await waitFor(() => expect(screen.getByText(/超过 1 轮/)).toBeTruthy())
    const last = JSON.parse(String((fetchImpl.mock.calls.at(-1) as unknown as [string, RequestInit])[1].body))
    // 最后一次请求之后补的 tool 回复不该再触发新请求，但历史要是完整的
    expect(last.messages.filter((m: { role: string }) => m.role === "tool").length).toBeGreaterThan(0)
  })

  it("服务不给工具 id 时，补的 id 跨轮不重复", async () => {
    const round = () =>
      sse([
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "peek", arguments: "{}" } }] } }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ])
    const fetchImpl = vi.fn().mockResolvedValueOnce(round()).mockResolvedValueOnce(sse(textReply("好")))
      .mockResolvedValueOnce(round()).mockResolvedValueOnce(sse(textReply("好")))
    const seen: string[] = []
    render(
      <LlmChat
        {...base}
        tools={[{ type: "function", function: { name: "peek" } }]}
        onToolCall={async ({ id }) => {
          seen.push(id)
          return {}
        }}
        fetchImpl={fetchImpl as unknown as typeof fetch}
      />,
    )
    ask("一")
    await waitFor(() => expect(seen.length).toBe(1))
    ask("二")
    await waitFor(() => expect(seen.length).toBe(2))

    // 两轮都从 call_0 开始的话，工具结果会串到上一轮的卡片上
    expect(seen[0]).not.toBe(seen[1])
  })

  it("输入框不等整段流跑完就清空", async () => {
    let release!: (r: Response) => void
    const fetchImpl = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve
        }),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("很慢的一句")

    // 流还没回来，输入框就该空了，否则整个生成期间都留着刚发的那句
    await waitFor(() => expect((input() as HTMLTextAreaElement).value).toBe(""))
    release(sse(textReply("回来了")))
    await waitFor(() => expect(screen.getByText("回来了")).toBeTruthy())
  })

  it("关掉密钥字段后，之前存下的密钥不再被发出去", async () => {
    localStorage.clear()
    localStorage.setItem(
      "blade-llm-override:/api/llm",
      JSON.stringify({ apiKey: "sk-old", baseURL: "http://kept/v1" }),
    )
    const fetchImpl = vi.fn(async () => sse(textReply("ok")))
    // 当前配置没打开 apiKey 字段
    render(<LlmChat {...base} advanced fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(fetchImpl).toHaveBeenCalled())
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit]
    expect(url).toBe("http://kept/v1/chat/completions")
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined()
  })
})

describe("中途停止", () => {
  it("保留已经吐出来的内容，不要清成一句「已停止」", async () => {
    // 发一段就挂住，点停止时按真实 fetch 的行为让流报 AbortError
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              `data: ${JSON.stringify({ choices: [{ delta: { content: "已经写了一半" } }] })}\n\n`,
            ),
          )
          init.signal?.addEventListener("abort", () =>
            controller.error(new DOMException("Aborted", "AbortError")),
          )
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    })
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("写点什么")
    await waitFor(() => expect(screen.getByText(/已经写了一半/)).toBeTruthy())
    fireEvent.click(screen.getByRole("button", { name: /停止/ }))

    // 清掉的话用户刚读到的内容没了，下一轮的上下文也跟着丢
    await waitFor(() => expect(screen.getByText(/已经写了一半（已停止）/)).toBeTruthy())
  })
})

describe("收尾与中途出错（来自 code-review）", () => {
  it("最后一个事件没有空行结尾也不能丢", async () => {
    // 不少兼容网关最后一段不补空行、也不发 [DONE]
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "前半段" } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ delta: { content: "，最后一句" } }] })}`,
      ]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("前半段，最后一句")).toBeTruthy())
  })

  it("流中途报错时保留已经吐出来的内容", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "已经答了一半" } }] })}\n\n`,
        `data: ${JSON.stringify({ error: { message: "上游断连" } })}\n\n`,
      ]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("上游断连")).toBeTruthy())
    // 抹掉的话用户刚读的内容没了，重试时模型也看不到这段上下文
    expect(screen.getByText("已经答了一半")).toBeTruthy()
  })
})

describe("再一轮 review 指出的收尾问题", () => {
  it("CRLF 分隔正好被网络分片切开也能认出边界", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({ choices: [{ delta: { content: "被切开了" } }] })}\r\n\r`,
        "\ndata: [DONE]\r\n\r\n",
      ]),
    )
    render(<LlmChat {...base} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("在吗")

    await waitFor(() => expect(screen.getByText("被切开了")).toBeTruthy())
  })

  it("没有执行入口时工具行标成失败，不给绿勾", async () => {
    const fetchImpl = vi.fn(async () =>
      sse([
        `data: ${JSON.stringify({
          choices: [{ delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "x", arguments: "{}" } }] } }],
        })}\n\n`,
        "data: [DONE]\n\n",
      ]),
    )
    render(<LlmChat {...base} tools={[{ type: "function", function: { name: "x" } }]} fetchImpl={fetchImpl as unknown as typeof fetch} />)

    ask("查一下")

    // 没执行却显示"完成"，等于骗人说查过了。摘要统一说「执行完成」后，失败标记落在工具行本身。
    await expandLatestExecutionProcess()
    await waitFor(() => {
      const row = document.querySelector('[part="tool-row"]')
      expect(row?.textContent).toContain("错误")
      expect(row?.textContent).not.toContain("完成")
    })
  })

  it("reset 之后不会再把「已停止」补回已清空的对话", async () => {
    let handle: { reset: () => void } | null = null
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(`data: ${JSON.stringify({ choices: [{ delta: { content: "写到一半" } }] })}\n\n`),
          )
          init.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")))
        },
      })
      return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream" } })
    })
    render(
      <LlmChat
        {...base}
        fetchImpl={fetchImpl as unknown as typeof fetch}
        onReady={(h) => {
          handle = h
        }}
      />,
    )

    ask("写点什么")
    await waitFor(() => expect(screen.getByText(/写到一半/)).toBeTruthy())
    act(() => handle?.reset())

    await waitFor(() => expect(screen.queryByText(/写到一半/)).toBeNull())
    await new Promise((r) => setTimeout(r, 200))
    expect(screen.queryByText(/已停止/)).toBeNull()
  })
})
