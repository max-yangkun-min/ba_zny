from __future__ import annotations

import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def test_web_build_copies_all_workspace_package_manifests_before_install() -> None:
    dockerfile = ROOT / "cicd" / "Dockerfile"
    install_marker = "pnpm install --frozen-lockfile"
    before_install = dockerfile.read_text().split(install_marker, maxsplit=1)[0]

    copied_sources = set(
        re.findall(r"^COPY\s+(web/(?:apps|packages)/[^ ]+/package\.json)\s+", before_install, re.MULTILINE)
    )
    workspace_package_jsons = {
        package_json.relative_to(ROOT).as_posix()
        for base in ("apps", "packages")
        for package_json in (ROOT / "web" / base).glob("*/package.json")
    }

    assert workspace_package_jsons <= copied_sources
