import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { MarkdownRenderer, type CodeBlockOverrides } from "../src/components/markdown"

describe("MarkdownRenderer 冒烟测试", () => {
  it("渲染基础 Markdown（标题/段落/加粗/列表/代码块/表格）", () => {
    const markdown = [
      "# 标题",
      "",
      "一段 **加粗** 和 *斜体* 文字，还有 `行内代码`。",
      "",
      "- 项目一",
      "- 项目二",
      "",
      "```js",
      "console.log('hi')",
      "```",
      "",
      "| a | b |",
      "| --- | --- |",
      "| 1 | 2 |",
    ].join("\n")
    const { container } = render(<MarkdownRenderer mode="static">{markdown}</MarkdownRenderer>)
    expect(container.querySelector("h1")?.textContent).toBe("标题")
    expect(container.querySelector("strong")?.textContent).toBe("加粗")
    expect(container.querySelector("em")?.textContent).toBe("斜体")
    expect(container.querySelector("code")?.textContent).toBe("行内代码")
    expect(container.querySelectorAll("li")).toHaveLength(2)
    expect(container.querySelector("pre code")?.className).toBe("language-js")
    expect(container.querySelector("table")).not.toBeNull()
    expect(container.querySelectorAll("td")).toHaveLength(2)
  })

  it("streaming 模式下增量追加内容能正确渲染", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">{"# 标"}</MarkdownRenderer>,
    )
    rerender(<MarkdownRenderer mode="streaming">{"# 标题\n\n第一段内容"}</MarkdownRenderer>)
    expect(container.querySelector("h1")?.textContent).toBe("标题")
    expect(container.querySelector("p")?.textContent).toBe("第一段内容")
  })

  it("script 标签不产生真实 DOM 元素", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"正文<script>window.pwned = true</script>"}</MarkdownRenderer>,
    )
    expect(container.querySelector("script")).toBeNull()
  })

  it("img onerror 属性被过滤", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{'<img src="x" onerror="window.pwned = true" />'}</MarkdownRenderer>,
    )
    const img = container.querySelector("img")
    expect(img).not.toBeNull()
    expect(img?.getAttribute("onerror")).toBeNull()
  })

  it("javascript: 协议链接被拒绝——整个 <a> 都不生成，只留文字", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"[click](javascript:alert(1))"}</MarkdownRenderer>,
    )
    expect(container.querySelector("a")).toBeNull()
    expect(container.textContent).toContain("click")
  })

  it("未闭合的加粗标记立即按最终形态渲染成 <strong>，并带 data-markdown-pending 标记——不是先展示成字面量再等闭合符跳变", () => {
    const { container } = render(
      <MarkdownRenderer mode="streaming">{"这是 **一段没有闭合的加粗文字"}</MarkdownRenderer>,
    )
    const strong = container.querySelector("strong")
    expect(strong).not.toBeNull()
    expect(strong?.textContent).toBe("一段没有闭合的加粗文字")
    expect(strong?.getAttribute("data-markdown-pending")).toBe("true")
    expect(container.textContent).not.toContain("**")
  })

  it("闭合符到达后 pending 标记消失，且 DOM 节点不被替换——满足'已展示内容不能再变'", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">{"这是 **一段还没闭合的加粗"}</MarkdownRenderer>,
    )
    const pendingStrong = container.querySelector("strong")
    expect(pendingStrong?.getAttribute("data-markdown-pending")).toBe("true")

    rerender(<MarkdownRenderer mode="streaming">{"这是 **一段还没闭合的加粗**，闭合了"}</MarkdownRenderer>)
    const resolvedStrong = container.querySelector("strong")
    expect(resolvedStrong).toBe(pendingStrong) // 同一个 DOM 节点，没有被卸载重建
    expect(resolvedStrong?.getAttribute("data-markdown-pending")).toBeNull()
    expect(resolvedStrong?.textContent).toBe("一段还没闭合的加粗")
  })

  it("已经完整闭合的加粗标记正常渲染成 <strong>——回归用例：heal-incomplete 曾经把每次出现的 ** 都当成独立的'开始标记'分别找各自的闭合符，导致真正的闭合符（它本身后面已经没有第三个 ** 了）被误判成'找不到闭合符'转义成字面反斜杠，一段完整闭合的加粗文字反而从未渲染成真正的 <strong>", () => {
    const { container } = render(
      <MarkdownRenderer mode="streaming">
        {"这是一段说明文字，包含**一处加粗内容**，后面还有更多文字。"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector("strong")?.textContent).toBe("一处加粗内容")
    expect(container.textContent).not.toContain("**")
  })

  it("疑似正在长成表格的表头行，在分隔行写完之前不显示原始竖线文字——避免闪烁", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">{"| 步骤 | 描述 |"}</MarkdownRenderer>,
    )
    // 分隔行还没写完：不该看到字面的竖线文字。
    expect(container.textContent).not.toContain("步骤")
    expect(container.querySelector("table")).toBeNull()

    rerender(
      <MarkdownRenderer mode="streaming">
        {"| 步骤 | 描述 |\n| --- | --- |\n| 1 | 宝玉梦醒 |\n"}
      </MarkdownRenderer>,
    )
    // 分隔行写完，确定是表格了：正常显示。
    expect(container.querySelector("table")).not.toBeNull()
    expect(container.textContent).toContain("步骤")
    expect(container.textContent).toContain("宝玉梦醒")
  })

  it("真的只是普通段落、碰巧以竖线开头，冻结之后正常显示", () => {
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming">{"| 这不是表格"}</MarkdownRenderer>,
    )
    rerender(
      <MarkdownRenderer mode="streaming">
        {"| 这不是表格\n\n第二段\n\n第三段"}
      </MarkdownRenderer>,
    )
    // 后面追加了两个新块，第一段确定冻结成普通段落——原样显示，不再憋着。
    expect(container.querySelector("table")).toBeNull()
    expect(container.textContent).toContain("这不是表格")
  })

  it("任务列表渲染出勾选框", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"- [x] 已完成\n- [ ] 未完成"}</MarkdownRenderer>,
    )
    const checkboxes = container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')
    expect(checkboxes).toHaveLength(2)
    expect(checkboxes[0].checked).toBe(true)
    expect(checkboxes[1].checked).toBe(false)
  })

  it("普通列表带项目符号——scoped-preflight 把 ul/ol 整体重置成 list-style: none，渲染器必须显式声明补回来", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"- 第一项\n- 第二项"}</MarkdownRenderer>,
    )
    expect(container.querySelector("ul")?.className).toContain("list-disc")
  })

  it("引用式链接/图片按定义解析——回归用例：render.tsx 原来没有 linkReference/imageReference 的 case，整段内容直接消失", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">
        {"点击[这个链接][ref]查看。\n\n![说明][img]\n\n[ref]: https://example.com\n[img]: https://example.com/a.png"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com")
    expect(container.querySelector("a")?.textContent).toBe("这个链接")
    expect(container.querySelector("img")?.getAttribute("src")).toBe("https://example.com/a.png")
  })

  it("词内下划线不是强调符——回归用例：user_id 这种写法流式过程中不应该被当成未闭合的斜体标记", () => {
    const { container } = render(
      <MarkdownRenderer mode="streaming">{"这个变量叫 user_id 存的是"}</MarkdownRenderer>,
    )
    expect(container.textContent).toContain("user_id")
    expect(container.querySelector("em")).toBeNull()
  })

  it("流式多段落的自定义容器标签闭合后保留全部子块——回归用例：分组元素原来拿第一个子块的对象引用当缓存 key，撞上它在未分组时自己的缓存条目，导致闭合标签和其余子块整个消失", () => {
    const before = "<details>\n\n第一段\n\n第二段\n\n第三段"
    const { container, rerender } = render(<MarkdownRenderer mode="streaming">{before}</MarkdownRenderer>)
    rerender(<MarkdownRenderer mode="streaming">{`${before}\n\n</details>`}</MarkdownRenderer>)
    expect(container.querySelector("details")).not.toBeNull()
    expect(container.textContent).toContain("第一段")
    expect(container.textContent).toContain("第二段")
    expect(container.textContent).toContain("第三段")
  })

  it("白名单里的标准 HTML 标签没有调用方覆盖时按原生标签渲染——回归用例：原来统一当成'没有意义的自定义标签'丢壳只留子内容", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"这是<mark>高亮</mark>和 H<sub>2</sub>O"}</MarkdownRenderer>,
    )
    expect(container.querySelector("mark")?.textContent).toBe("高亮")
    expect(container.querySelector("sub")?.textContent).toBe("2")
  })

  it("宽表格包一层横向滚动容器", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"| a | b |\n| --- | --- |\n| 1 | 2 |"}</MarkdownRenderer>,
    )
    const wrapper = container.querySelector(".blade-chat-table-wrapper")
    expect(wrapper).not.toBeNull()
    expect(wrapper?.querySelector("table")).not.toBeNull()
  })

  it("代码块的 data-block-offset 跨冻结边界保持相对完整输入的绝对值——回归用例：尾部重新解析出来的树原来从没被 shiftPositions 搬过，代码块位置会随着冻结边界推进而改变，两个不同位置的代码块也可能撞上同一个值", () => {
    const prefix = "第一段落\n\n第二段落\n\n第三段落\n\n"
    const full = `${prefix}\`\`\`json\n{}\n\`\`\`\n\n第五段\n\n第六段`
    const { container, rerender } = render(<MarkdownRenderer mode="streaming">{prefix}</MarkdownRenderer>)
    rerender(<MarkdownRenderer mode="streaming">{full}</MarkdownRenderer>)
    const code = container.querySelector("code[data-block-offset]")
    expect(Number(code?.getAttribute("data-block-offset"))).toBe(full.indexOf("```json"))
  })

  it("原生 HTML 标准行内标签（不是对应 markdown 语法）正常渲染——回归用例：换引擎前 streamdown 走 rehype-sanitize 默认 schema 本来就允许这些标签，换引擎后默认白名单没有覆盖，会整段退化成转义后的尖括号文字", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">
        {'这是<strong>重要</strong>信息，还有<a href="https://example.com">链接</a>，以及<em>斜体</em>。'}
      </MarkdownRenderer>,
    )
    expect(container.querySelector("strong")?.textContent).toBe("重要")
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://example.com")
    expect(container.querySelector("em")?.textContent).toBe("斜体")
    expect(container.textContent).not.toContain("<strong>")
  })

  it("原生 <a> 标签的 javascript: 协议依然被拦截，扩大白名单不能绕开危险协议黑名单", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{'<a href="javascript:alert(1)">点击</a>'}</MarkdownRenderer>,
    )
    expect(container.querySelector("a")?.getAttribute("href")).toBeNull()
  })

  it("标签名撞上 Object 原型链属性时不崩溃——回归用例：allowedTags[tagName] 原来是裸的属性查找，<constructor> 会命中继承来的 Object 构造函数，当成属性数组调用 .map 直接崩溃整条消息渲染", () => {
    for (const tag of ["constructor", "toString", "hasOwnProperty", "valueOf"]) {
      const { container, unmount } = render(
        <MarkdownRenderer mode="static">{`<${tag}>正文</${tag}>`}</MarkdownRenderer>,
      )
      expect(container.textContent).toContain("正文")
      unmount()
    }
  })

  it("代码块语言名撞上 Object 原型链属性时不崩溃——回归用例：codeBlockOverrides?.[code.lang] 原来是裸的属性查找，lang 是 constructor 时会命中继承来的 Object 构造函数当成覆盖组件用，createElement 渲染时报错", () => {
    const { container } = render(
      <MarkdownRenderer mode="static" codeBlockOverrides={{ python: () => null }}>
        {"```constructor\nprint(1)\n```"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector("pre code")?.textContent).toContain("print(1)")
  })

  it("allowedTags 重新声明已有标签时保留内置属性，不整体覆盖——回归用例：{...DEFAULT_ALLOWED_TAGS, ...custom} 浅拼接会让 details: ['class'] 这种声明把内置的 open 属性挤掉", () => {
    const { container } = render(
      <MarkdownRenderer mode="static" allowedTags={{ details: ["class"] }}>
        {'<details open class="x">\n\n正文\n\n</details>'}
      </MarkdownRenderer>,
    )
    const details = container.querySelector("details")
    expect(details).not.toBeNull()
    expect(details?.open).toBe(true)
    expect(details?.getAttribute("class")).toBe("x")
  })

  it("容器型标签没有配对上闭合标签时保持字面量文本，不渲染成空壳——回归用例：原来只要开始标签在白名单里就直接渲染成真实元素（哪怕从没找到匹配的闭合标签），<details>\\n\\nbody 会先渲染出一个空的 <details></details>、body 留在壳外面，等 </details> 真正到达后 body 又突然跳进壳里，产生一次不该有的结构跳变", () => {
    const { container } = render(
      <MarkdownRenderer mode="streaming">{"<details>\n\nbody"}</MarkdownRenderer>,
    )
    expect(container.querySelector("details")).toBeNull()
    expect(container.textContent).toContain("<details>")
    expect(container.textContent).toContain("body")
  })

  it("void 标签（比如 <br>）单独出现时仍然正常渲染，不受容器标签的限制影响", () => {
    const { container } = render(<MarkdownRenderer mode="static">{"第一行<br>第二行"}</MarkdownRenderer>)
    expect(container.querySelector("br")).not.toBeNull()
  })

  it("重复的引用式链接定义取第一个，跟 CommonMark 规范一致——回归用例：collectDefinitions 原来无条件覆盖，导致取到最后一个定义而不是第一个", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">
        {"这是[链接][ref]。\n\n[ref]: /first\n\n[ref]: /second"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector("a")?.getAttribute("href")).toBe("/first")
  })

  it("反斜杠转义的标记流式过程中保持字面量——回归用例：\\* 这种转义符号原来会被当成未闭合的强调符，在文末补一个不存在的合成星号，出现在跟这段转义完全无关的后续文字末尾", () => {
    const { container } = render(
      <MarkdownRenderer mode="streaming">{"3\\*4=12，还有更多文字在后面"}</MarkdownRenderer>,
    )
    expect(container.textContent).toBe("3*4=12，还有更多文字在后面")
    expect(container.querySelector("em")).toBeNull()
  })

  it("没有空行分隔开始/结束标签的容器标签也能正常渲染——回归用例：CommonMark 会把这种更常见的紧凑写法合并解析成一个 html 节点，parseSingleTag 只认'整段就是一个标签'，原来整段退化成转义文字", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">{"<details>\n<summary>标题</summary>\n正文\n</details>"}</MarkdownRenderer>,
    )
    expect(container.querySelector("details")).not.toBeNull()
    expect(container.querySelector("summary")?.textContent).toBe("标题")
    expect(container.textContent).toContain("正文")
    expect(container.textContent).not.toContain("<summary>")
  })

  it("嵌套同名容器标签正确配对——回归用例：原来找结束标签只找同名的第一个，不算嵌套深度，内层的结束标签会被误判成外层的，导致外层提前结束、外层结束标签本身变成可见文字", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">
        {"<details>\n\n外层前段\n\n<details>\n\n内层内容\n\n</details>\n\n外层后段\n\n</details>"}
      </MarkdownRenderer>,
    )
    const outers = container.querySelectorAll("details")
    expect(outers).toHaveLength(2)
    expect(container.textContent).toContain("外层后段")
    expect(container.textContent).not.toContain("</details>")
  })

  it("codeBlockOverrides 换了引用之后，已经冻结的代码块也要按新配置重新渲染——回归用例：按块缓存原来只认冻结块自身的对象引用，不管渲染配置有没有变，异步才拿到的 override 永远生效不到已经冻结的那部分内容", () => {
    function FancyBlock({ code }: { code: string }) {
      return <div data-testid="fancy">{code}</div>
    }
    const text = "第一段\n\n第二段\n\n第三段\n\n```mermaid\ngraph TD;\n```\n\n第五段\n\n第六段"
    const { container, rerender } = render(<MarkdownRenderer mode="streaming">{text}</MarkdownRenderer>)
    expect(container.querySelector('[data-testid="fancy"]')).toBeNull()

    const overrides: CodeBlockOverrides = { mermaid: FancyBlock }
    rerender(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {text}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="fancy"]')).not.toBeNull()
  })

  it("同一个脚注被引用多次时每次引用有独立 id 和回链——回归用例：原来每次引用都用同一个 fnref-<identifier>，重复 id 是无效 HTML，且脚注区只渲染一条回链，第二次及之后的引用点点了回链也跳不回自己", () => {
    const { container } = render(
      <MarkdownRenderer mode="static">
        {"第一次引用[^note]，第二次也引用[^note]。\n\n[^note]: 内容"}
      </MarkdownRenderer>,
    )
    const refIds = [...container.querySelectorAll("sup")].map((el) => el.id)
    expect(new Set(refIds).size).toBe(refIds.length)
    expect(container.querySelectorAll("li a")).toHaveLength(2)
  })

  it("脚注引用/定义所在的块跨过冻结边界之后，脚注区不会消失，编号和回链也保持正确——回归用例：脚注编号/引用点 id/定义内容原来是 renderNode 遍历到脚注节点时顺手填的副作用，按块缓存命中冻结块会跳过 renderNode，冻结块里的脚注就再也不会重新填充这几张表，脚注区可能整体消失或者编号错位", () => {
    const step1 = "正文引用[^note]。\n\n[^note]: 说明内容"
    const { container, rerender } = render(<MarkdownRenderer mode="streaming">{step1}</MarkdownRenderer>)
    expect(container.querySelector(".footnotes")).not.toBeNull()
    expect(container.querySelector("sup a")?.textContent).toBe("1")

    // 追加更多段落，让引用所在的段落先跨过冻结边界。
    const step2 = `${step1}\n\n第二段。`
    rerender(<MarkdownRenderer mode="streaming">{step2}</MarkdownRenderer>)
    expect(container.querySelector(".footnotes")).not.toBeNull()
    expect(container.querySelector("sup a")?.textContent).toBe("1")

    // 再追加，让脚注定义本身也跨过冻结边界。
    const step3 = `${step2}\n\n第三段。`
    rerender(<MarkdownRenderer mode="streaming">{step3}</MarkdownRenderer>)
    expect(container.querySelector(".footnotes")).not.toBeNull()
    expect(container.querySelector("sup a")?.textContent).toBe("1")
    expect(container.querySelectorAll("li a")).toHaveLength(1)

    // 两处都已经冻结之后继续追加，脚注区应该继续稳定存在。
    const step4 = `${step3}\n\n第四段。`
    rerender(<MarkdownRenderer mode="streaming">{step4}</MarkdownRenderer>)
    expect(container.querySelector(".footnotes")).not.toBeNull()
    expect(container.querySelector("sup a")?.textContent).toBe("1")
  })

  it("代码块覆盖组件（比如 mermaid）在围栏可能还没写完时不接管渲染——回归用例：原来每次流式追加都会立刻挂载覆盖组件，对着一堆通常语法无效的半截内容反复触发一次昂贵渲染，界面会卡顿甚至短暂报错", () => {
    const renderCalls = vi.fn()
    function FakeDiagram({ code }: { code: string }) {
      renderCalls(code)
      return <div data-testid="diagram">{code}</div>
    }
    const overrides: CodeBlockOverrides = { mermaid: FakeDiagram }
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {"说明文字\n\n```mermaid\ngraph"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram"]')).toBeNull()
    expect(renderCalls).not.toHaveBeenCalled()

    rerender(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {"说明文字\n\n```mermaid\ngraph TD;\n```\n\n后续说明"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram"]')).not.toBeNull()
  })

  it("嵌套在引用块里的代码块同样要暂缓覆盖组件接管——回归用例：原来只跟顶层最后一个节点做对象引用比较，嵌套代码块的容器（blockquote）才是顶层节点、代码块本身永远不等于它，导致嵌套场景下这条'围栏可能还没写完就先别接管'的保护形同虚设，每一帧都立刻挂载覆盖组件", () => {
    const renderCalls = vi.fn()
    function FakeDiagram({ code }: { code: string }) {
      renderCalls(code)
      return <div data-testid="diagram-nested">{code}</div>
    }
    const overrides: CodeBlockOverrides = { mermaid: FakeDiagram }
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {"> 说明文字\n>\n> ```mermaid\n> graph"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram-nested"]')).toBeNull()
    expect(renderCalls).not.toHaveBeenCalled()

    rerender(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {"> 说明文字\n>\n> ```mermaid\n> graph TD;\n> ```\n\n后续说明"}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram-nested"]')).not.toBeNull()
  })

  it("代码块覆盖组件是消息真正最后一块时，切到 static 模式后仍然正确接管——验证'暂缓接管'和'消息说完后 mode 该切换'这两个各自的修复合起来不会互相卡死", () => {
    function FakeDiagram({ code }: { code: string }) {
      return <div data-testid="diagram2">{code}</div>
    }
    const overrides: CodeBlockOverrides = { mermaid: FakeDiagram }
    const text = "说明文字\n\n```mermaid\ngraph TD;\n```"
    const { container, rerender } = render(
      <MarkdownRenderer mode="streaming" codeBlockOverrides={overrides}>
        {text}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram2"]')).toBeNull()
    rerender(
      <MarkdownRenderer mode="static" codeBlockOverrides={overrides}>
        {text}
      </MarkdownRenderer>,
    )
    expect(container.querySelector('[data-testid="diagram2"]')).not.toBeNull()
  })
})
