import { mkdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs"
import { existsSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"
import { dirname, join, normalize, resolve, sep } from "node:path"
import type { Plugin } from "vite"

const WEBDAV_BASE_PATH = "/frontend_config"
const LOCAL_STORAGE_DIR = resolve(process.cwd(), "webdav_frontend_config")
const ALLOWED_METHODS = "GET, PUT, DELETE, OPTIONS"
const MAX_BODY_SIZE_BYTES = 1024 * 1024

function ensureStorageDir() {
  if (!existsSync(LOCAL_STORAGE_DIR)) {
    mkdirSync(LOCAL_STORAGE_DIR, { recursive: true })
  }
}

function applyCorsHeaders(response: ServerResponse) {
  response.setHeader("Access-Control-Allow-Origin", "*")
  response.setHeader("Access-Control-Allow-Methods", ALLOWED_METHODS)
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, Depth, Accept")
  response.setHeader("Access-Control-Expose-Headers", "Content-Length")
}

function getRequestPath(request: IncomingMessage) {
  const requestUrl = new URL(request.url ?? "/", "http://localhost")
  return requestUrl.pathname
}

function resolveLocalPath(requestPath: string) {
  const relativePath = requestPath.slice(WEBDAV_BASE_PATH.length).replace(/^\/+/, "")
  const normalizedPath = normalize(relativePath)
  const localPath = join(LOCAL_STORAGE_DIR, normalizedPath)

  if (
    normalizedPath.startsWith("..") ||
    (!localPath.startsWith(`${LOCAL_STORAGE_DIR}${sep}`) && localPath !== LOCAL_STORAGE_DIR)
  ) {
    return null
  }

  return localPath
}

async function readBody(request: IncomingMessage) {
  const chunks: Uint8Array[] = []
  let totalBytes = 0

  for await (const chunk of request) {
    const nextChunk = typeof chunk === "string" ? Buffer.from(chunk) : chunk
    totalBytes += nextChunk.byteLength

    if (totalBytes > MAX_BODY_SIZE_BYTES) {
      const error = new Error("Payload Too Large")
      error.name = "PayloadTooLargeError"
      throw error
    }

    chunks.push(nextChunk)
  }

  return Buffer.concat(chunks)
}

function send(response: ServerResponse, statusCode: number, body?: string | Buffer) {
  response.statusCode = statusCode
  if (body !== undefined) {
    response.end(body)
    return
  }
  response.end()
}

export function webdavDevPlugin(): Plugin {
  ensureStorageDir()

  return {
    name: "webdav-dev-plugin",
    configureServer(server) {
      server.middlewares.use(async (request, response, next) => {
        const requestPath = getRequestPath(request)

        if (requestPath !== WEBDAV_BASE_PATH && !requestPath.startsWith(`${WEBDAV_BASE_PATH}/`)) {
          next()
          return
        }

        applyCorsHeaders(response)

        if (request.method === "OPTIONS") {
          send(response, 204)
          return
        }

        const localPath = resolveLocalPath(requestPath)

        if (!localPath) {
          send(response, 400, "Invalid path")
          return
        }

        if (request.method === "GET") {
          if (!existsSync(localPath) || statSync(localPath).isDirectory()) {
            send(response, 404, "Not Found")
            return
          }

          if (localPath.endsWith(".json")) {
            response.setHeader("Content-Type", "application/json; charset=utf-8")
          }

          send(response, 200, readFileSync(localPath))
          return
        }

        if (request.method === "PUT") {
          try {
            ensureStorageDir()
            mkdirSync(dirname(localPath), { recursive: true })
            const body = await readBody(request)
            const fileExists = existsSync(localPath)
            writeFileSync(localPath, body)
            send(response, fileExists ? 204 : 201)
          } catch (error) {
            if (error instanceof Error && error.name === "PayloadTooLargeError") {
              send(response, 413, error.message)
              return
            }

            send(response, 500, error instanceof Error ? error.message : "Internal Server Error")
          }
          return
        }

        if (request.method === "DELETE") {
          if (!existsSync(localPath)) {
            send(response, 404, "Not Found")
            return
          }

          try {
            if (statSync(localPath).isDirectory()) {
              rmSync(localPath, { recursive: true, force: true })
            } else {
              unlinkSync(localPath)
            }
            send(response, 204)
          } catch (error) {
            send(response, 500, error instanceof Error ? error.message : "Internal Server Error")
          }
          return
        }

        response.setHeader("Allow", ALLOWED_METHODS)
        send(response, 405, "Method Not Allowed")
      })
    },
  }
}
