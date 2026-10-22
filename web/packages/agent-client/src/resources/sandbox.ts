import type { BladeClient } from "../blade-client"

export interface SandboxScriptRequest {
  script: string
  cwd: string
  /** Seconds, up to 120; defaults to 120. */
  timeout?: number
}
export interface SandboxScriptResult {
  /** Combined stdout and stderr for diagnostics. */
  output: string
  stdout: string
  stdout_truncated: boolean
  exit_code: number | null
  timed_out: boolean
  error: string | null
}

/** Model-free execution in the authenticated user's sandbox. */
export class SandboxResource {
  constructor(private client: BladeClient) {}
  execute(input: SandboxScriptRequest): Promise<SandboxScriptResult> {
    return this.client.json("POST", "/api/sandbox/execute", input)
  }
}
