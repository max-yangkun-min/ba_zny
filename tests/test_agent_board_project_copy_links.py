"""A saved project must not keep absolute links into its former draft."""

import os
import shutil
from pathlib import Path

from blade_agent.server.routes.agent_board import _copy_workspace_tree


def test_copy_rewrites_only_internal_absolute_links(tmp_path: Path) -> None:
    source = tmp_path / "draft"
    source.mkdir()
    (source / "assets").mkdir()
    (source / "assets" / "note.txt").write_text("draft content", encoding="utf-8")
    (source / "internal.txt").symlink_to(source / "assets" / "note.txt")
    (source / "internal-dir").symlink_to(source / "assets", target_is_directory=True)
    (source / "relative.txt").symlink_to("assets/note.txt")
    external = tmp_path / "external.txt"
    external.write_text("external content", encoding="utf-8")
    (source / "external-link.txt").symlink_to(external)

    target = tmp_path / "project"
    _copy_workspace_tree(source, target)
    shutil.rmtree(source)

    assert (target / "internal.txt").read_text(encoding="utf-8") == "draft content"
    assert (target / "internal-dir" / "note.txt").read_text(encoding="utf-8") == "draft content"
    assert not os.path.isabs(os.readlink(target / "internal.txt"))
    assert not os.path.isabs(os.readlink(target / "internal-dir"))
    assert os.readlink(target / "relative.txt") == "assets/note.txt"
    assert os.readlink(target / "external-link.txt") == str(external)
