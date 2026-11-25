"""The case desk test fixture's command hook gives recoverable send feedback."""

import json
import re
import shlex
import subprocess
from pathlib import Path

import pytest


@pytest.mark.process
@pytest.mark.parametrize(
    ("tool", "args", "denied"),
    [
        (
            "lazy:run",
            {
                "tool": "connector:mail/messages.send",
                "arguments": {"text": "身份证110101199001011234"},
            },
            True,
        ),
        (
            "bash:Bash",
            {"command": "mail-cli send --body 身份证110101199001011234"},
            True,
        ),
        (
            "lazy:run",
            {
                "tool": "connector:mail/messages.send",
                "arguments": {"text": "身份证尾号1234"},
            },
            False,
        ),
        (
            "lazy:run",
            {
                "tool": "pack:case-desk/cases/pack_records_query",
                "arguments": {"filter": {"case_no": "110101199001011234"}},
            },
            False,
        ),
    ],
    ids=["mail-id", "bash-send-id", "redacted-retry", "read-only"],
)
def test_confidentiality_hook(tool, args, denied):
    path = Path(__file__).parents[1] / "ba/internal/pack/testdata/case-desk/pack.json"
    manifest = json.loads(path.read_text())
    rule = manifest["hooks"]["PreToolUse"][0]
    assert re.search(rule["matcher"], tool), "style matcher misses the runtime tool name"
    command = rule["hooks"][0]["command"]
    result = subprocess.run(
        shlex.split(command),
        input=json.dumps({"tool_name": tool, "tool_input": args}),
        text=True,
        capture_output=True,
        timeout=3,
        check=False,
    )
    assert result.returncode == (2 if denied else 0), result.stderr
    if denied:
        assert "隐藏个人信息" in result.stdout
        assert "110101199001011234" not in result.stdout
