import { execFile } from "node:child_process"
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"

import { afterEach, describe, expect, it } from "vitest"

const execFileAsync = promisify(execFile)
const pythonExecutable = process.env.PYTHON ?? process.env.PYTHON3 ?? "python3"
const runnerPath = join(process.cwd(), "src", "skill-runner.py")

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

describe("skill-runner.py", () => {
  it("supports list/detail/run and filters injected session_dir from detail schema", async () => {
    const skillDir = await createSkillFixture()
    const sessionDir = join(skillDir, "session")

    const listResult = await runRunner(skillDir, ["--list"])
    expect(listResult).toEqual([{ name: "sample_tool", description: "sample tool" }])

    const detailResult = await runRunner(skillDir, ["--detail", "sample_tool"])
    expect(detailResult).toMatchObject({
      name: "sample_tool",
      description: "sample tool",
    })
    expect(detailResult.args_schema.properties).toEqual({
      value: { title: "Value", type: "integer" },
      label: { default: "x", title: "Label", type: "string" },
    })
    expect(detailResult.args_schema.required).toEqual(["value"])

    const runResult = await runRunner(skillDir, [
      "--run",
      "sample_tool",
      "--session-dir",
      sessionDir,
      "--args",
      JSON.stringify({ value: 7, label: "ok" }),
    ])
    expect(runResult).toEqual({
      success: true,
      result: {
        session_dir: sessionDir,
        value: 7,
        label: "ok",
      },
    })
  })

  it("returns an empty list when tools.py is missing", async () => {
    const skillDir = await mkdtemp(join(tmpdir(), "skill-runner-empty-"))
    tempDirs.push(skillDir)

    const listResult = await runRunner(skillDir, ["--list"])
    expect(listResult).toEqual([])
  })
})

async function createSkillFixture(): Promise<string> {
  const skillDir = await mkdtemp(join(tmpdir(), "skill-runner-"))
  tempDirs.push(skillDir)
  await mkdir(join(skillDir, "scripts"), { recursive: true })
  await writeFile(
    join(skillDir, "tools.py"),
    [
      "from scripts.demo import sample_tool",
      "",
      '__all__ = ["sample_tool"]',
      "",
    ].join("\n"),
    "utf8",
  )
  await writeFile(
    join(skillDir, "scripts", "demo.py"),
    [
      "from typing import Annotated",
      "from langchain.tools import tool",
      "from langchain_core.tools import InjectedToolArg",
      "",
      "@tool",
      "async def sample_tool(session_dir: Annotated[str, InjectedToolArg], value: int, label: str = \"x\") -> dict:",
      "    \"sample tool\"",
      "    return {\"session_dir\": session_dir, \"value\": value, \"label\": label}",
      "",
    ].join("\n"),
    "utf8",
  )

  return skillDir
}

async function runRunner(skillDir: string, args: string[]): Promise<any> {
  const { stdout } = await execFileAsync(pythonExecutable, [runnerPath, skillDir, ...args], {
    maxBuffer: 10 * 1024 * 1024,
  })
  return JSON.parse(stdout)
}
