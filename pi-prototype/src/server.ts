#!/usr/bin/env node

import { config as loadEnv } from "dotenv"

import { createApp } from "./server/app.js"

interface ServerCliOptions {
  workspace: string
  port: number
}

async function main(): Promise<void> {
  loadEnv()
  const options = parseCliArgs(process.argv.slice(2))
  const { server } = createApp({ workspace: options.workspace })
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject)
    server.listen(options.port, () => {
      console.log(`[pi-server] listening on http://localhost:${options.port}`)
      resolvePromise()
    })
  })
}

function parseCliArgs(argv: string[]): ServerCliOptions {
  let workspace = `${process.cwd()}/workspace`
  let port = 8927

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--workspace") {
      const value = argv[index + 1]
      if (!value) {
        throw new Error("--workspace 缺少路径参数")
      }
      workspace = value
      index += 1
      continue
    }
    if (arg === "--port") {
      const value = argv[index + 1]
      if (!value) {
        throw new Error("--port 缺少端口参数")
      }
      const parsed = Number(value)
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`无效端口: ${value}`)
      }
      port = parsed
      index += 1
      continue
    }
  }

  return { workspace, port }
}

void main()
