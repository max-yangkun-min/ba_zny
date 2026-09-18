import type { AcceptedPlugin, AtRule, Helpers, Plugin, Root, Rule } from "postcss"
import postcssPresetEnv from "postcss-preset-env"

/**
 * 低版本浏览器构建的 CSS 降级（只在 VITE_LEGACY_BROWSERS=1 时挂进 PostCSS）。
 *
 * Tailwind v4 的产物依赖几样 Chromium 90 / Firefox 78 没有的能力：
 *   - `@layer`（Chrome 99）：不认的内核会把整层规则丢掉，页面等于没有样式
 *   - `oklch()`（Chrome 111）：默认调色板全是它
 *   - 独立的 `translate` / `rotate` / `scale` 属性（Chrome 104）：Dialog 的居中位移靠它，
 *     不认的内核上所有 Dialog 从「放到中心再回移一半」变成「左上角贴在屏幕中心」，落到右下象限
 *   - `dvh` / `svh` / `lvh`（Chrome 108）：整条声明作废，用它限高的弹窗按内容撑开、按钮跑出屏幕
 *     （这里刻意不写出具体类名：Tailwind 的扫描器会把注释里的类名也当成候选，生成多余的工具类）
 *
 * 前两样交给 postcss-preset-env；后两样它不处理，由下面的插件补。
 */

const INDIVIDUAL_TRANSFORM_PROPS = new Set(["translate", "rotate", "scale"])
const VIEWPORT_UNIT = /(\d)(?:d|s|l)v(h|w|min|max)\b/g
const FALLBACK_SUPPORTS = "not (translate: 0)"

/**
 * 回退不按单条规则各拼一个 `transform`：Tailwind 把 translate / rotate / scale 各自发成独立的工具类
 * 规则，同一个元素叠了几个类就命中几条规则。独立属性天然按属性组合，而 `transform` 是一个属性，
 * 后命中的规则会整个覆盖前面的。所以每条参与的规则只在回退里设置自己那部分变量，`transform`
 * 统一是下面这一个引用变量的表达式——变量靠级联组合，表达式处处相同，覆盖不丢信息。
 */
const VAR_TRANSLATE_X = "--blade-legacy-translate-x"
const VAR_TRANSLATE_Y = "--blade-legacy-translate-y"
const VAR_ROTATE = "--blade-legacy-rotate"
const VAR_SCALE_X = "--blade-legacy-scale-x"
const VAR_SCALE_Y = "--blade-legacy-scale-y"
export const COMPOSED_TRANSFORM =
  `translate(var(${VAR_TRANSLATE_X}, 0), var(${VAR_TRANSLATE_Y}, 0)) ` +
  `rotate(var(${VAR_ROTATE}, 0deg)) ` +
  `scale(var(${VAR_SCALE_X}, 1), var(${VAR_SCALE_Y}, 1))`

/**
 * 自定义属性会继承。没有这一条，父元素设过 translate、子元素只设了 scale 时，子元素的回退会把
 * 父元素的位移也带上——独立属性之间没有这种关系。做法与 Tailwind 给 `--tw-*` 变量兜底的一样：
 * 用特异性为 0 的通配规则给每个元素一份中性默认值，元素读到的永远是自己这一份；工具类规则
 * 特异性更高，只覆盖自己设置的那几个变量，同一元素上的组合不受影响。
 */
export const RESET_SELECTOR = "*, ::before, ::after"
export const RESET_VARIABLES: Record<string, string> = {
  [VAR_TRANSLATE_X]: "0",
  [VAR_TRANSLATE_Y]: "0",
  [VAR_ROTATE]: "0deg",
  [VAR_SCALE_X]: "1",
  [VAR_SCALE_Y]: "1",
}

/** 按顶层空白切分，括号里的空白不算：`var(--a, 1 2) 3` → [`var(--a, 1 2)`, `3`]。 */
export function splitTopLevel(value: string): string[] {
  const parts: string[] = []
  let depth = 0
  let current = ""
  for (const char of value.trim()) {
    if (char === "(") depth += 1
    if (char === ")") depth -= 1
    if (/\s/.test(char) && depth === 0) {
      if (current) parts.push(current)
      current = ""
      continue
    }
    current += char
  }
  if (current) parts.push(current)
  return parts
}

/**
 * 把 `scale` 的一个分量换成老 `transform` 语法接受的数字。独立 `scale` 属性接受百分比
 * （Tailwind 的 `scale-125` 发的是 `--tw-scale-x: 125%`），`transform: scale()` 在 Chromium 90 的
 * 语法里只接受数字，`scale(125%, 125%)` 整条作废。`var(--x)` 从同一条规则里的自定义属性解析；
 * 解析不了（跨规则的变量、calc 等）返回 null，这条规则就不出 scale 回退，而不是发一条无效值。
 */
export function toScaleNumber(value: string, customProperties: Record<string, string>): string | null {
  const trimmed = value.trim()
  const viaVar = /^var\((--[\w-]+)(?:\s*,\s*(.+))?\)$/.exec(trimmed)
  if (viaVar) {
    const [, name, fallback] = viaVar
    const resolved = customProperties[name] ?? fallback
    return resolved === undefined ? null : toScaleNumber(resolved, customProperties)
  }
  if (/^-?\d*\.?\d+%$/.test(trimmed)) return String(Number.parseFloat(trimmed) / 100)
  if (/^-?\d*\.?\d+$/.test(trimmed)) return trimmed
  return null
}

export interface FallbackVariables {
  [name: string]: string
}

/**
 * 一条规则里的独立 transform 属性 → 它在回退里要设置的变量。没有可设置的返回 null。
 * translate 的分量原样透传（`translate()` 接受长度、百分比和 var）；rotate 只处理单个角度；
 * scale 见 toScaleNumber。
 */
export function toFallbackVariables(
  declarations: Record<string, string>,
  customProperties: Record<string, string> = {},
): FallbackVariables | null {
  const vars: FallbackVariables = {}
  const { translate, rotate, scale } = declarations
  if (translate && translate !== "none") {
    const [x, y = "0"] = splitTopLevel(translate)
    vars[VAR_TRANSLATE_X] = x
    vars[VAR_TRANSLATE_Y] = y
  }
  if (rotate && rotate !== "none") {
    const parts = splitTopLevel(rotate)
    if (parts.length === 1) vars[VAR_ROTATE] = parts[0]
  }
  if (scale && scale !== "none") {
    const [x, y = x] = splitTopLevel(scale)
    const sx = toScaleNumber(x, customProperties)
    const sy = toScaleNumber(y, customProperties)
    if (sx !== null && sy !== null) {
      vars[VAR_SCALE_X] = sx
      vars[VAR_SCALE_Y] = sy
    }
  }
  return Object.keys(vars).length > 0 ? vars : null
}

function isFallbackWrapper(node: unknown): node is AtRule {
  const candidate = node as AtRule | undefined
  return candidate?.type === "atrule" && candidate.name === "supports" && candidate.params === FALLBACK_SUPPORTS
}

function isInsideFallback(rule: Rule): boolean {
  return isFallbackWrapper(rule.parent)
}

function hasResetAlready(root: Root): boolean {
  let found = false
  root.walkAtRules("supports", (atRule) => {
    if (atRule.params !== FALLBACK_SUPPORTS) return
    if (atRule.nodes?.some((node) => node.type === "rule" && node.selector === RESET_SELECTOR)) found = true
  })
  return found
}

/** 这条规则后面已经紧跟着它的回退（同一份 CSS 被处理第二次时）。 */
function hasFallbackAlready(rule: Rule): boolean {
  const next = rule.next()
  if (!isFallbackWrapper(next)) return false
  return next.nodes?.some((node) => node.type === "rule" && node.selector === rule.selector) ?? false
}

/**
 * 给用了独立 transform 属性的规则补回退，包在 `@supports not (translate: 0)` 里：认识独立属性的
 * 浏览器跳过它，不会把位移叠加两次。规则自己已经写了 `transform` 的不动——两者在新浏览器上是
 * 叠加关系，老内核上只能二选一，保留作者显式写的那个。
 */
export function legacyCssFallbacks(): Plugin {
  return {
    postcssPlugin: "blade-legacy-css-fallbacks",
    OnceExit(root: Root, { rule: createRule, atRule: createAtRule }: Helpers) {
      root.walkDecls((decl) => {
        if (VIEWPORT_UNIT.test(decl.value)) decl.value = decl.value.replace(VIEWPORT_UNIT, "$1v$2")
        VIEWPORT_UNIT.lastIndex = 0
      })

      const pending: Array<[Rule, AtRule]> = []
      root.walkRules((rule) => {
        if (isInsideFallback(rule) || hasFallbackAlready(rule)) return
        const found: Record<string, string> = {}
        const customProperties: Record<string, string> = {}
        let hasTransform = false
        rule.each((node) => {
          if (node.type !== "decl") return
          if (node.prop === "transform") hasTransform = true
          if (node.prop.startsWith("--")) customProperties[node.prop] = node.value
          if (INDIVIDUAL_TRANSFORM_PROPS.has(node.prop)) found[node.prop] = node.value
        })
        if (hasTransform) return
        const vars = toFallbackVariables(found, customProperties)
        if (vars === null) return
        const fallback = createRule({ selector: rule.selector })
        for (const [prop, value] of Object.entries(vars)) fallback.append({ prop, value })
        fallback.append({ prop: "transform", value: COMPOSED_TRANSFORM })
        const wrapper = createAtRule({ name: "supports", params: FALLBACK_SUPPORTS })
        wrapper.append(fallback)
        pending.push([rule, wrapper])
      })
      for (const [rule, wrapper] of pending) rule.after(wrapper)

      // 关键帧里写的 transform 在动画期间会整个盖掉上面的回退：Dialog 的 enter 动画那一两百毫秒里，
      // 元素从「左上角贴在屏幕中心」滑向居中，而不是原地缩放进入。给关键帧里的 transform 前面拼上
      // 同一个组合表达式，动画期间也带着元素自己的位移。变量未设置时表达式是恒等变换，
      // 所以对不走回退的浏览器也无副作用；已经拼过的不重复拼。
      if (pending.length > 0) {
        root.walkAtRules(/^(-webkit-)?keyframes$/, (keyframes) => {
          keyframes.walkDecls("transform", (decl) => {
            if (decl.value.includes(VAR_TRANSLATE_X)) return
            decl.value = decl.value.trim() === "none" ? COMPOSED_TRANSFORM : `${COMPOSED_TRANSFORM} ${decl.value}`
          })
        })
      }

      if (pending.length > 0 && !hasResetAlready(root)) {
        const reset = createRule({ selector: RESET_SELECTOR })
        for (const [prop, value] of Object.entries(RESET_VARIABLES)) reset.append({ prop, value })
        const wrapper = createAtRule({ name: "supports", params: FALLBACK_SUPPORTS })
        wrapper.append(reset)
        root.prepend(wrapper)
      }
    },
  }
}

export function legacyPostcssPlugins(targets: string[]): AcceptedPlugin[] {
  const browsers = targets.map((target) => target.replace(/^([a-z]+)(\d+)$/, "$1 $2"))
  return [
    postcssPresetEnv({
      browsers,
      features: { "cascade-layers": true, "oklab-function": true, "color-mix": true, "nesting-rules": true },
    }),
    legacyCssFallbacks(),
  ]
}
