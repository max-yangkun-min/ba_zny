"""Prepare package dependencies inside the sandbox; keep stdout for MCP."""

import os
import subprocess
import sys
import tomllib
import venv
from pathlib import Path

root = Path(__file__).resolve().parent
python = root / ".venv" / "bin" / "python"
requirements = tomllib.loads((root / "pyproject.toml").read_text())["project"][
    "dependencies"
]
if not python.exists():
    venv.EnvBuilder(with_pip=True, system_site_packages=True).create(root / ".venv")
check = subprocess.run(
    [
        str(python),
        "-c",
        "import importlib.metadata; assert importlib.metadata.version('mcp') == '1.30.0'",
    ],
    check=False,
    stdout=sys.stderr,
    stderr=sys.stderr,
)
if check.returncode:
    subprocess.run(
        [
            str(python),
            "-m",
            "pip",
            "install",
            "--disable-pip-version-check",
            *requirements,
        ],
        check=True,
        stdout=sys.stderr,
        stderr=sys.stderr,
    )
if "--prepare" not in sys.argv:
    os.execv(str(python), [str(python), str(root / "server.py")])
