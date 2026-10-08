"""插件发布包的构建标识注入。

「更新已生效」的状态展示必须有实际版本/包标识证据，否则不得显示已生效。构建标识
由插件包全部内容派生，任何代码/资源变化（不只 manifest.json）都会改变 id；打包时
注入 config.js，插件上报、服务端回显，客户端据此比对。这里只验证打包侧两个纯函数。
"""

from __future__ import annotations

from pathlib import Path

from blade_agent.server.browser.routes import (
    _extension_build_id,
    _packaged_extension_config,
)


def test_build_id_is_stable_for_unchanged_package(tmp_path: Path) -> None:
    (tmp_path / "manifest.json").write_text('{"manifest_version":3,"name":"x"}', encoding="utf-8")
    (tmp_path / "background.js").write_text("console.log(1)", encoding="utf-8")
    first = _extension_build_id(tmp_path)
    second = _extension_build_id(tmp_path)
    assert first == second
    assert len(first) == 8


def test_build_id_changes_when_manifest_changes(tmp_path: Path) -> None:
    (tmp_path / "manifest.json").write_text('{"manifest_version":3,"name":"x"}', encoding="utf-8")
    before = _extension_build_id(tmp_path)
    (tmp_path / "manifest.json").write_text('{"manifest_version":3,"name":"y"}', encoding="utf-8")
    after = _extension_build_id(tmp_path)
    assert before != after


def test_build_id_changes_when_non_manifest_file_changes(tmp_path: Path) -> None:
    """Codex P2：只改代码/资源、manifest 不变时也必须产生新 id。"""
    (tmp_path / "manifest.json").write_text('{"manifest_version":3,"name":"x"}', encoding="utf-8")
    (tmp_path / "background.js").write_text("console.log(1)", encoding="utf-8")
    before = _extension_build_id(tmp_path)
    (tmp_path / "background.js").write_text("console.log(2)", encoding="utf-8")
    after = _extension_build_id(tmp_path)
    assert before != after


def test_build_id_ignores_node_modules(tmp_path: Path) -> None:
    """node_modules 是构建中间产物，不应影响「插件文件变了没有」的答案。"""
    (tmp_path / "manifest.json").write_text('{"manifest_version":3,"name":"x"}', encoding="utf-8")
    (tmp_path / "node_modules").mkdir()
    (tmp_path / "node_modules" / "dep.js").write_text("console.log('dep')", encoding="utf-8")
    before = _extension_build_id(tmp_path)
    (tmp_path / "node_modules" / "dep.js").write_text("console.log('changed')", encoding="utf-8")
    after = _extension_build_id(tmp_path)
    assert before == after


def test_build_id_empty_when_no_files(tmp_path: Path) -> None:
    assert _extension_build_id(tmp_path) == ""


def test_packaged_config_injects_server_and_build_id(tmp_path: Path) -> None:
    config = tmp_path / "config.js"
    config.write_text(
        'export const DEFAULT_BA_URL = "http://localhost:8020";\n'
        'export const EXTENSION_BUILD_ID = "";\n'
        'export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";\n',
        encoding="utf-8",
    )
    out = _packaged_extension_config(config, "https://agent.bladeai.com.cn", "deadbeef")
    assert 'export const DEFAULT_BA_URL = "https://agent.bladeai.com.cn";' in out
    assert 'export const EXTENSION_BUILD_ID = "deadbeef";' in out
    # 其它配置行不被吞掉
    assert 'export const EXTENSION_AUTH_CLIENT_ID = "blade-browser-extension";' in out
