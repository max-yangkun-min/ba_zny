import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import ts from "typescript"
import { afterEach, describe, expect, it } from "vitest"
import { generateSocketTypes } from "../scripts/gen-types.mjs"

const schemas = {
  client_to_server: {
    "asr:audio": null,
    "chat:send": {
      title: "ChatSend",
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
      additionalProperties: false,
    },
  },
  server_to_client: {},
  ack_events: {},
}
const tempDirs = []

function tempOutput() {
  const dir = mkdtempSync(join(tmpdir(), "socket-types-"))
  tempDirs.push(dir)
  return join(dir, "socket-events.ts")
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe("Socket.IO type generation", () => {
  it("creates the destination directory without an existing output", async () => {
    const outputPath = join(dirname(tempOutput()), "nested", "socket-events.ts")
    await generateSocketTypes(schemas, outputPath)
    expect(readFileSync(outputPath, "utf8")).toContain('"asr:audio": (payload: AsrAudioPayload) => void')
  })

  it("ignores old manual overrides and produces the same bytes on cold and hot generation", async () => {
    const cold = tempOutput()
    const hot = tempOutput()
    writeFileSync(hot, "// MANUAL OVERRIDES START\nexport type AsrAudioPayload = string\n// MANUAL OVERRIDES END\n")
    await generateSocketTypes(schemas, cold)
    await generateSocketTypes(schemas, hot)
    expect(readFileSync(hot)).toEqual(readFileSync(cold))
  })

  it("produces identical bytes on repeated generation", async () => {
    const outputPath = tempOutput()
    await generateSocketTypes(schemas, outputPath)
    const first = readFileSync(outputPath)
    await generateSocketTypes(schemas, outputPath)
    expect(readFileSync(outputPath)).toEqual(first)
  })

  it("typechecks every ASR shape in a cold-generated event interface", async () => {
    const outputPath = tempOutput()
    await generateSocketTypes(schemas, outputPath)
    const consumerPath = join(dirname(outputPath), "consumer.ts")
    writeFileSync(consumerPath, `
import type { ClientToServerEvents } from "./socket-events"
declare const send: ClientToServerEvents["asr:audio"]
send(new ArrayBuffer(4))
send(new Uint8Array(4))
send({ pcm: new ArrayBuffer(4), request_id: "request-1" })
send({ pcm: new Uint8Array(4), request_id: "request-2" })
send({ pcm: new Uint8Array(4) })
// @ts-expect-error PCM must remain binary
send({ pcm: "audio", request_id: "request-3" })
// @ts-expect-error The request ID is a string
send({ pcm: new Uint8Array(4), request_id: 3 })
// @ts-expect-error Bare text is not an audio frame
send("audio")
`)
    const program = ts.createProgram([consumerPath], {
      noEmit: true,
      strict: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    })
    expect(ts.getPreEmitDiagnostics(program).map((diagnostic) =>
      ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    )).toEqual([])
  })
})
