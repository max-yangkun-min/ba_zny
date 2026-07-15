from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
CODING_TEMPLATES = ROOT / "coding_templates"
CANONICAL_BRIDGE = CODING_TEMPLATES / "basic-app/frontend/src/lib/page-selection-bridge.ts"
TEMPLATE_ENTRIES = [
    CODING_TEMPLATES / "basic-app/frontend/src/main.tsx",
    CODING_TEMPLATES / "electron-app/src/main.tsx",
]
TEMPLATE_BRIDGES = [
    CODING_TEMPLATES / "electron-app/src/lib/page-selection-bridge.ts",
]


def test_app_templates_install_page_selection_bridge() -> None:
    for entry in TEMPLATE_ENTRIES:
        text = entry.read_text()
        assert "installPageSelectionBridge" in text, entry
        assert "installPageSelectionBridge()" in text, entry


def test_app_templates_share_page_selection_bridge() -> None:
    canonical = CANONICAL_BRIDGE.read_text()
    for bridge in TEMPLATE_BRIDGES:
        assert bridge.read_text() == canonical, bridge
