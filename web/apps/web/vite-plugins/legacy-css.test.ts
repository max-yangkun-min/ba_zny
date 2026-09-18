import postcss from "postcss"
import { describe, expect, it } from "vitest"
import {
  COMPOSED_TRANSFORM,
  RESET_SELECTOR,
  legacyCssFallbacks,
  splitTopLevel,
  toFallbackVariables,
  toScaleNumber,
} from "./legacy-css"

const run = (css: string) => postcss([legacyCssFallbacks()]).process(css, { from: undefined }).css
const compact = (css: string) => css.replace(/\s+/g, "")

describe("splitTopLevel", () => {
  it("只按括号外的空白切分", () => {
    expect(splitTopLevel("var(--tw-translate-x) var(--tw-translate-y)")).toEqual([
      "var(--tw-translate-x)",
      "var(--tw-translate-y)",
    ])
    expect(splitTopLevel("calc(1px + 2px) 3px")).toEqual(["calc(1px + 2px)", "3px"])
  })
})

describe("toScaleNumber", () => {
  it("百分比换成数字，数字原样", () => {
    expect(toScaleNumber("125%", {})).toBe("1.25")
    expect(toScaleNumber("0.95", {})).toBe("0.95")
  })

  it("var() 从同一规则的自定义属性解析，解析不了就放弃", () => {
    expect(toScaleNumber("var(--tw-scale-x)", { "--tw-scale-x": "125%" })).toBe("1.25")
    expect(toScaleNumber("var(--tw-scale-x, 110%)", {})).toBe("1.1")
    expect(toScaleNumber("var(--tw-scale-x)", {})).toBeNull()
    expect(toScaleNumber("calc(1 + 1)", {})).toBeNull()
  })
})

describe("toFallbackVariables", () => {
  it("translate 缺 y 时补 0，scale 缺 y 时沿用 x", () => {
    expect(toFallbackVariables({ translate: "10px" })).toEqual({
      "--blade-legacy-translate-x": "10px",
      "--blade-legacy-translate-y": "0",
    })
    expect(toFallbackVariables({ scale: "0.95" })).toEqual({
      "--blade-legacy-scale-x": "0.95",
      "--blade-legacy-scale-y": "0.95",
    })
  })

  it("scale 的百分比变量按同规则的声明换算", () => {
    expect(
      toFallbackVariables({ scale: "var(--tw-scale-x) var(--tw-scale-y)" }, { "--tw-scale-x": "125%", "--tw-scale-y": "125%" }),
    ).toEqual({ "--blade-legacy-scale-x": "1.25", "--blade-legacy-scale-y": "1.25" })
  })

  it("none 与解析不了的 scale 不产生回退", () => {
    expect(toFallbackVariables({ translate: "none" })).toBeNull()
    expect(toFallbackVariables({ scale: "var(--elsewhere)" })).toBeNull()
  })
})

describe("legacyCssFallbacks", () => {
  it("给独立 translate 补一条包在 @supports not 里的变量 + 统一 transform", () => {
    const out = run(".c{translate:var(--x) var(--y)}")
    expect(out).toContain(".c{translate:var(--x) var(--y)}")
    expect(compact(out)).toContain(
      compact(`@supports not (translate: 0){.c{--blade-legacy-translate-x:var(--x);--blade-legacy-translate-y:var(--y);transform:${COMPOSED_TRANSFORM}}}`),
    )
  })

  it("Tailwind 的百分比 scale 变量被换算成数字", () => {
    const out = run(".scale-125{--tw-scale-x:125%;--tw-scale-y:125%;scale:var(--tw-scale-x) var(--tw-scale-y)}")
    expect(compact(out)).toContain("--blade-legacy-scale-x:1.25")
    expect(out).not.toContain("scale(125%")
  })

  it("同一元素叠加的 translate 与 rotate 规则各设自己的变量、共用同一个 transform 表达式", () => {
    const out = run(".t{translate:0 4px}\n.r{rotate:45deg}")
    expect(compact(out)).toContain("--blade-legacy-translate-y:4px")
    expect(compact(out)).toContain("--blade-legacy-rotate:45deg")
    expect(out.split(COMPOSED_TRANSFORM).length - 1).toBe(2)
  })

  it("有回退时在最前面给每个元素一份中性默认值，变量不会沿 DOM 继承", () => {
    const out = run(".p{translate:0 4px}")
    expect(out.indexOf(RESET_SELECTOR)).toBeGreaterThanOrEqual(0)
    expect(out.indexOf(RESET_SELECTOR)).toBeLessThan(out.indexOf(".p{"))
    expect(compact(out)).toContain(
      compact(`@supports not (translate: 0){${RESET_SELECTOR}{--blade-legacy-translate-x:0;--blade-legacy-translate-y:0;--blade-legacy-rotate:0deg;--blade-legacy-scale-x:1;--blade-legacy-scale-y:1}}`),
    )
    expect(out.split(RESET_SELECTOR).length - 1).toBe(1)
  })

  it("关键帧里的 transform 前面拼上组合表达式，动画期间保留元素自己的位移", () => {
    const out = run(".p{translate:0 4px}@keyframes enter{from{transform:scale3d(.95,.95,1)}}@keyframes exit{to{transform:none}}")
    expect(compact(out)).toContain(compact(`from{transform:${COMPOSED_TRANSFORM} scale3d(.95,.95,1)}`))
    expect(compact(out)).toContain(compact(`to{transform:${COMPOSED_TRANSFORM}}`))
    expect(run(out)).toBe(out)
  })

  it("没有回退时关键帧原样不动", () => {
    const css = "@keyframes enter{from{transform:scale(.95)}}"
    expect(run(css)).toBe(css)
  })

  it("没有任何回退时不发默认值规则", () => {
    expect(run(".a{color:red}")).not.toContain("@supports")
  })

  it("规则自己写了 transform 就不动", () => {
    expect(run(".c{translate:1px;transform:rotate(1deg)}")).not.toContain("@supports")
  })

  it("重复处理不会再给回退规则叠一层", () => {
    const once = run(".c{translate:1px}")
    expect(run(once)).toBe(once)
  })

  it("dvh / svh / lvh 退化成 vh，普通 vh 不受影响", () => {
    expect(run(".a{height:min(620px,100dvh - 1rem)}")).toContain("100vh - 1rem")
    expect(run(".a{height:50svh;width:10lvw}")).toContain("height:50vh;width:10vw")
    expect(run(".a{height:100vh}")).toBe(".a{height:100vh}")
  })
})
