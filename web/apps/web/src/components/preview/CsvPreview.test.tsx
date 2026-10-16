import { renderToStaticMarkup } from "react-dom/server"
import { describe, expect, it } from "vitest"
import { CsvPreview } from "./CsvPreview"

describe("CSV preview parsing", () => {
  it.each([",", "\t", ";"])("detects %j with trailing empty records", (delimiter) => {
    const html = renderToStaticMarkup(<CsvPreview content={`项目${delimiter}数值\n测试${delimiter}43\n\n`} />)
    expect(html).not.toContain("CSV 解析检测到错误")
    expect(html).toContain(">数值</th>")
    expect(html).toContain(">43</td>")
  })

  it("accepts a single column without a delimiter warning", () => {
    const html = renderToStaticMarkup(<CsvPreview content={"项目\n测试\n"} />)
    expect(html).not.toContain("CSV 解析检测到错误")
    expect(html).toContain(">测试</td>")
  })

  it("preserves quoted newlines and empty fields", () => {
    const html = renderToStaticMarkup(<CsvPreview content={'项目,数值\n"第一行\n\n第三行",\n,43\n'} />)
    expect(html).not.toContain("CSV 解析检测到错误")
    expect(html).toContain("第一行\n\n第三行")
    expect(html).toContain(">43</td>")
    expect((html.match(/<tr(?: |>)/g) ?? []).length).toBe(3)
  })

  it("preserves intentional blank records between rows", () => {
    const html = renderToStaticMarkup(<CsvPreview content={"h1,h2\na,b\n\nc,d\n"} />)
    expect(html).not.toContain("CSV 解析检测到错误")
    expect((html.match(/<tr(?: |>)/g) ?? []).length).toBe(4)
    expect(html).toContain(">d</td>")
  })

  it("still warns about unclosed quotes", () => {
    const html = renderToStaticMarkup(<CsvPreview content={'项目,数值\n"测试,43'} />)
    expect(html).toContain("CSV 解析检测到错误")
    expect(html).toContain("Quoted field unterminated")
  })
})
