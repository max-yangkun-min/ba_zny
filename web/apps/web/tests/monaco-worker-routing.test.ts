import { describe, expect, it } from "vitest"

import { createMonacoWorker } from "../src/lib/monaco-worker-routing"

class EditorWorker {}
class JsonWorker {}
class CssWorker {}
class HtmlWorker {}
class TypeScriptWorker {}

const workers = {
  editor: EditorWorker,
  json: JsonWorker,
  css: CssWorker,
  html: HtmlWorker,
  typescript: TypeScriptWorker,
}

describe("createMonacoWorker", () => {
  it.each([
    ["typescript", TypeScriptWorker],
    ["javascript", TypeScriptWorker],
    ["json", JsonWorker],
    ["css", CssWorker],
    ["scss", CssWorker],
    ["less", CssWorker],
    ["html", HtmlWorker],
    ["handlebars", HtmlWorker],
    ["razor", HtmlWorker],
    ["markdown", EditorWorker],
  ])("routes %s models to the matching worker", (label, expectedWorker) => {
    expect(createMonacoWorker(label, workers)).toBeInstanceOf(expectedWorker)
  })
})
