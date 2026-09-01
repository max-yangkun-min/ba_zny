import { loader } from "@monaco-editor/react"
import * as monaco from "monaco-editor"
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker"
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker"
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker"
import typescriptWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker"
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker"
import { createMonacoWorker } from "@/lib/monaco-worker-routing"

/**
 * Monaco 默认通过 jsdelivr CDN 拉取自己的运行时；本项目部署在离线环境，
 * 必须改用打包进产物的本地 monaco（见 CLAUDE.md 的「禁止外部 CDN」约束）。
 *
 * Monaco 会按模型语言自动请求诊断、提示等语言能力，即使编辑器是只读的。
 * 因此必须按 language label 返回匹配的 worker；统一返回 editor.worker 会导致
 * TypeScript 等语言请求缺少 requestHandler，并产生未处理的 Promise rejection。
 *
 * 体积说明：barrel 引入会把全部内置语言打进 MonacoCodeView 的懒加载 chunk
 * （~3.6MB，gzip ~0.9MB），只在首次打开代码文件时下载、之后走缓存；
 * 部署环境为局域网，暂不做按语言裁剪。若要瘦身，改从 editor.api 引入
 * 并只注册 basic-languages 里实际用到的语言即可。
 */
let configured = false

/** GitHub Light / GitHub Dark 的代码配色。 */
const GITHUB_LIGHT_RULES = [
  { token: "keyword", foreground: "cf222e" },
  { token: "keyword.flow", foreground: "cf222e" },
  { token: "keyword.json", foreground: "0550ae" },
  { token: "string", foreground: "0a3069" },
  { token: "string.escape", foreground: "0550ae" },
  { token: "number", foreground: "0550ae" },
  { token: "comment", foreground: "6e7781" },
  { token: "comment.doc", foreground: "6e7781" },
  { token: "type", foreground: "953800" },
  { token: "type.identifier", foreground: "953800" },
  { token: "tag", foreground: "116329" },
  { token: "metatag", foreground: "116329" },
  { token: "attribute.name", foreground: "0550ae" },
  { token: "attribute.value", foreground: "0a3069" },
  { token: "delimiter", foreground: "1f2328" },
  { token: "operator", foreground: "cf222e" },
  { token: "regexp", foreground: "0a3069" },
]

const GITHUB_DARK_RULES = [
  { token: "keyword", foreground: "ff7b72" },
  { token: "keyword.flow", foreground: "ff7b72" },
  { token: "keyword.json", foreground: "79c0ff" },
  { token: "string", foreground: "a5d6ff" },
  { token: "string.escape", foreground: "79c0ff" },
  { token: "number", foreground: "79c0ff" },
  { token: "comment", foreground: "8b949e" },
  { token: "comment.doc", foreground: "8b949e" },
  { token: "type", foreground: "ffa657" },
  { token: "type.identifier", foreground: "ffa657" },
  { token: "tag", foreground: "7ee787" },
  { token: "metatag", foreground: "7ee787" },
  { token: "attribute.name", foreground: "79c0ff" },
  { token: "attribute.value", foreground: "a5d6ff" },
  { token: "delimiter", foreground: "e6edf3" },
  { token: "operator", foreground: "ff7b72" },
  { token: "regexp", foreground: "a5d6ff" },
]

export function setupMonaco() {
  if (configured) return
  configured = true

  ;(globalThis as unknown as { MonacoEnvironment: unknown }).MonacoEnvironment = {
    getWorker: (_moduleId: string, label: string) =>
      createMonacoWorker(label, {
        editor: editorWorker,
        json: jsonWorker,
        css: cssWorker,
        html: htmlWorker,
        typescript: typescriptWorker,
      }),
  }

  loader.config({ monaco })

  // 背景透明让容器主题色透出；行号、缩进竖线用弱灰，避免喧宾夺主。
  monaco.editor.defineTheme("blade-light", {
    base: "vs",
    inherit: true,
    rules: GITHUB_LIGHT_RULES,
    colors: {
      "editor.background": "#00000000",
      "editorGutter.background": "#00000000",
      "editor.foreground": "#1f2328",
      "editorLineNumber.foreground": "#a1a8b0",
      "editorLineNumber.activeForeground": "#57606a",
      "editorIndentGuide.background1": "#d0d7de66",
      "editorIndentGuide.activeBackground1": "#8c959f80",
    },
  })
  monaco.editor.defineTheme("blade-dark", {
    base: "vs-dark",
    inherit: true,
    rules: GITHUB_DARK_RULES,
    colors: {
      "editor.background": "#00000000",
      "editorGutter.background": "#00000000",
      "editor.foreground": "#e6edf3",
      "editorLineNumber.foreground": "#6e7681",
      "editorLineNumber.activeForeground": "#e6edf3",
      "editorIndentGuide.background1": "#30363d99",
      "editorIndentGuide.activeBackground1": "#6e768199",
    },
  })
}
