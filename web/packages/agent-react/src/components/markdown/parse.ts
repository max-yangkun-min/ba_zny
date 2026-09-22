import { fromMarkdown } from "mdast-util-from-markdown"
import { gfmFromMarkdown } from "mdast-util-gfm"
import { cjkFriendlyExtension } from "micromark-extension-cjk-friendly"
import { gfm } from "micromark-extension-gfm"
import type { Root } from "mdast"

/**
 * Markdown 字符串 -> mdast 语法树，启用 GFM（表格、任务列表、脚注、
 * 自动链接），禁用删除线，波浪号保留为原文。不做增量缓存——那是 `incremental.ts` 的职责，这里只是纯函数
 * 封装，方便增量解析对"整篇重新解析"和"只解析一段尾部"复用同一套扩展配置。
 *
 * `cjkFriendlyExtension` 覆盖了 CommonMark 默认的强调符号（`**`/`_`）
 * flanking 判断——按标准规则，中文标点紧贴在闭合标记前、后面又紧跟着
 * 普通汉字（既不是空白也不是标点）时，这个闭合标记既不算左 flanking
 * 也不算右 flanking，整段 `**xxx**` 会被判定成没有真正的闭合符，渲染成
 * 字面量星号——这是中文场景下最常见的加粗写法，例如"这一问是：**重点
 * 内容**下一句"，标准 CommonMark 库（真实生产环境验证过）都会渲染
 * 失败。换引擎前 streamdown 通过 `@streamdown/cjk`（内部就是这个
 * 扩展）解决了这个问题，新引擎必须带上同一个扩展，否则是从"迁移前能用"
 * 倒退成"迁移后不能用"。必须排在 `gfm()` 之前——它需要在 GFM 扩展
 * （比如删除线）接管同一批触发字符之前先接管强调符号的 tokenizer，
 * 这是上游包自己文档里写明的顺序要求。
 */
export function parseMarkdown(markdown: string): Root {
  return fromMarkdown(markdown, {
    extensions: [cjkFriendlyExtension(), gfm(), { disable: { null: ["strikethrough"] } }],
    mdastExtensions: [gfmFromMarkdown()],
  })
}
