from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
APP_SHELL = ROOT / "web/apps/web/src/components/layout/AppShell.tsx"
UNIFIED_SHELL = ROOT / "web/apps/web/src/components/layout/UnifiedShell.tsx"


def test_chat_route_main_panel_layout_is_saved_across_refresh() -> None:
    text = APP_SHELL.read_text()
    assert 'autoSaveId="chat-route-main-v1"' in text
    assert 'id="chat-route-center"' in text
    assert 'id="chat-route-right"' in text
    assert "order={1}" in text
    assert "order={2}" in text


def test_chat_route_shell_panel_layout_is_saved_per_variant() -> None:
    text = UNIFIED_SHELL.read_text()
    assert "autoSaveId={`unified-shell-${variant}-v1`}" in text
    assert 'id="unified-shell-sidebar"' in text
    assert 'id="unified-shell-main"' in text
    assert "order={1}" in text
    assert "order={2}" in text
