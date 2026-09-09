"""Shipped plugins use the normal package validation and activation pipeline."""

from functools import lru_cache
import hashlib
import io
import json
import os
from pathlib import Path
import zipfile

from .hub import InstalledItem

MOCK_CENTER = "mock-center"


def mock_center_package() -> bytes:
    return _mock_center_package(os.environ.get("MOCK_CENTER_URL", "").strip())


@lru_cache(maxsize=4)
def _mock_center_package(data_source_url: str) -> bytes:
    root = Path(__file__).parent / "builtin" / MOCK_CENTER
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for source, target in (("plugin.json", "plugin.json"), ("mcp.json", "mcp.json"),
                               ("server.py.txt", "server.py"), ("app.html", "app.html")):
            info = zipfile.ZipInfo(target)
            info.external_attr = 0o100644 << 16
            content = (root / source).read_bytes()
            if source == "mcp.json":
                config = json.loads(content)
                config["mcpServers"][MOCK_CENTER]["args"] += ["--url", data_source_url]
                content = json.dumps(config).encode("utf-8")
            archive.writestr(info, content)
    return buffer.getvalue()


def mock_center_item() -> InstalledItem:
    return InstalledItem("plugins", MOCK_CENTER, hashlib.sha256(mock_center_package()).hexdigest(), {"source": "builtin"})
