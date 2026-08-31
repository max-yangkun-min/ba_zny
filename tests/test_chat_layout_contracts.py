from __future__ import annotations

import re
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


def test_unified_shell_keeps_one_source_of_truth_for_sidebar_width() -> None:
    """侧栏宽度只能有一个权威来源。

    原来这里断言 PanelGroup 必须带 autoSaveId。#2028 把它移除了：侧栏展开/收起
    已经由 sidebarMode（受控时来自 AppShell 的 desktopSidebarMode + 落盘偏好）
    统一管理，react-resizable-panels 自带的布局快照是另一套互不知情的持久化，
    两边不一致时首帧会先落在旧宽度再被同步 effect 纠正，出现一次可见的抖动。

    所以契约反过来了：这里**不该**有 autoSaveId。面板标识与顺序仍要保持，
    它们是布局结构本身。
    """
    text = UNIFIED_SHELL.read_text()
    assert "autoSaveId" not in _strip_comments(text)
    assert 'id="unified-shell-sidebar"' in text
    assert 'id="unified-shell-main"' in text
    assert "order={1}" in text
    assert "order={2}" in text


def _strip_comments(text: str) -> str:
    """去掉 JSX 注释块——文件里那段说明本身就提到了 autoSaveId。"""
    return re.sub(r"\{/\*.*?\*/\}", "", text, flags=re.DOTALL)
