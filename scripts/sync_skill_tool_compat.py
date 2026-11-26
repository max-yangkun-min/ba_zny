#!/usr/bin/env python3
"""Copy the runner's compatibility code into the standalone sandbox CLI."""

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
RUNNER = ROOT / "host/src/blade_agent/host/execution/langchain_runner.py"
CLI = ROOT / "builtin/clis/langchain2cli/langchain2cli.py"
START = "# BEGIN SKILL TOOL COMPATIBILITY\n"
END = "# END SKILL TOOL COMPATIBILITY\n"


def sync_cli(cli_source: str, runner_source: str) -> str:
    before, _, block = cli_source.partition(START)
    _, _, after = block.partition(END)
    shared = runner_source.split(START, 1)[1].split(END, 1)[0]
    if not block or not after:
        raise ValueError("Missing compatibility block in the CLI")
    return before + START + shared + END + after


if __name__ == "__main__":
    CLI.write_text(
        sync_cli(CLI.read_text(encoding="utf-8"), RUNNER.read_text(encoding="utf-8")),
        encoding="utf-8",
    )
