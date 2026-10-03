"""项目导入的额外工作空间目录：归档目录名用序号分配，不从路径派生。

覆盖 _project_import_export.py 里 workspace_dir_names 这份"归档目录名 <->
原始路径"精确映射——多个手动选中的额外工作空间路径（不管 basename 是否
相同）导出时都各自分配一个序号目录名（0、1、2……），导入时靠 manifest 里的
这份映射把它们精确落回各自独立的目标目录，不依赖任何名字比对。
"""

from __future__ import annotations

import pytest

import io
import json
import tarfile
from pathlib import Path

from fastapi.testclient import TestClient

from auth_test_utils import get_current_auth_harness
from blade_agent.server.app import create_app
from blade_agent.server.deps import get_user_db
from blade_agent.server.routes._project_import_export import (
    _assign_workspace_dir_names,
    _resolve_project_dir,
    preview_project_import,
)
from blade_agent.server.routes.agent_board import _resolve_user_home


pytestmark = pytest.mark.usefixtures("offline_app_runtime")


def _make_client(tmp_path: Path) -> TestClient:
    workspace = tmp_path / "workspace"
    skills = tmp_path / "skills"
    workspace.mkdir(exist_ok=True)
    skills.mkdir(exist_ok=True)
    return TestClient(create_app(workspace=workspace, skills_path=skills))


def _auth(user_id: str = "u1") -> dict[str, str]:
    user_db = get_user_db()
    if user_db.get_by_id(user_id) is None:
        user_db.ensure_casdoor_user(user_id, f"user-{user_id}")
    token = get_current_auth_harness().issue_token(
        sub=user_id,
        preferred_username=f"user-{user_id}",
    )
    return {"Authorization": f"Bearer {token}"}


def _add_json(tar: tarfile.TarFile, name: str, payload: object) -> None:
    raw = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def _add_file(tar: tarfile.TarFile, name: str, text: str) -> None:
    raw = text.encode("utf-8")
    info = tarfile.TarInfo(name)
    info.size = len(raw)
    tar.addfile(info, io.BytesIO(raw))


def test_assign_workspace_dir_names_uses_index_regardless_of_basename() -> None:
    """归档目录名直接用序号，不管 basename 是否相同、是否跟项目名撞、
    路径带不带尾部斜杠——这些以前各自需要一条特判的场景，现在天然不存在。
    """
    result = _assign_workspace_dir_names(
        ["/root/a/shared", "/root/b/shared", "/root/shared-2/"]
    )
    assert result == {
        "/root/a/shared": "0",
        "/root/b/shared": "1",
        "/root/shared-2/": "2",
    }


def test_assign_workspace_dir_names_skips_reserved_indices() -> None:
    """项目自身容器目录的 basename 可能碰巧是纯数字（比如 /root/0），跟序号
    分配器天然产出的候选字符串撞车。导入预览页（ProjectImportExport.tsx 的
    isProjectWorkspaceDir）还留了一条兼容旧归档格式的启发式规则，靠"归档
    目录名是否等于项目自身 basename"判断某个 workspace_dirs 条目是不是项目
    自己的目录——巧合撞上的话，会把额外工作空间的条目误判成项目自己的目录、
    从导入界面的可选映射列表里过滤掉。传 reserved 参数把这个 basename
    预留掉，序号分配时直接跳过，从根上避免这次巧合。
    """
    result = _assign_workspace_dir_names(
        ["/root/a/shared", "/root/b/shared"], reserved={"0"}
    )
    assert result == {
        "/root/a/shared": "1",
        "/root/b/shared": "2",
    }


def _build_archive_with_two_workspace_dirs() -> bytes:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "带两个额外工作空间的项目",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": ["/root/proj-a/shared", "/root/proj-b/shared"],
                "workspace_dir_names": {
                    "/root/proj-a/shared": "0",
                    "/root/proj-b/shared": "1",
                },
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(tar, "export/board_sessions.json", [])
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "project content\n")
        _add_file(tar, "export/workspace_files/0/a.txt", "from proj-a\n")
        _add_file(tar, "export/workspace_files/1/b.txt", "from proj-b\n")
    return buffer.getvalue()


def test_import_keeps_multiple_workspace_dirs_separate(tmp_path: Path) -> None:
    """两个 basename 相同的额外工作空间目录（proj-a/shared、proj-b/shared）
    必须精确落回各自独立的目标目录，不能因为 basename 一样被合并。这里没传
    workspace_dir_mapping（表单可选字段，直接调 API 常见），验证默认目标路径
    用的是精确还原出来的原始路径本身——不是无意义的序号 /root/0、/root/1，
    也不是只取 basename 拼出来的 /root/shared（两者 basename 相同，那样反而
    会在宿主文件系统上真撞车，比序号路径更糟）。
    """
    client = _make_client(tmp_path)

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={
            "file": (
                "project.tar.gz",
                _build_archive_with_two_workspace_dirs(),
                "application/gzip",
            )
        },
        data={"workspace_path": "/root/imported-app"},
    )

    assert response.status_code == 200, response.text

    user_home = _resolve_user_home("u1")
    proj_a_host_dir = _resolve_project_dir("/root/proj-a/shared", user_home)
    proj_b_host_dir = _resolve_project_dir("/root/proj-b/shared", user_home)

    assert (proj_a_host_dir / "a.txt").read_text(encoding="utf-8") == "from proj-a\n"
    assert (proj_b_host_dir / "b.txt").read_text(encoding="utf-8") == "from proj-b\n"
    # 两个目录不能被合并：各自只包含自己的文件
    assert not (proj_a_host_dir / "b.txt").exists()
    assert not (proj_b_host_dir / "a.txt").exists()


def test_import_uses_dir_name_when_original_path_unknown(tmp_path: Path) -> None:
    """极端情况下（归档里的 workspace_dir_names 缺失某个 dir_name 对应的原始
    路径，反猜也猜不出来），完全没有线索时才退回用序号目录名本身当默认路径，
    至少还能找到文件，不会直接丢失。
    """
    client = _make_client(tmp_path)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "缺原始路径线索",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": [],
                "workspace_dir_names": {},
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(tar, "export/board_sessions.json", [])
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "project content\n")
        _add_file(tar, "export/workspace_files/0/x.txt", "orphan content\n")

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={"file": ("project.tar.gz", buffer.getvalue(), "application/gzip")},
        data={"workspace_path": "/root/imported-orphan"},
    )

    assert response.status_code == 200, response.text
    user_home = _resolve_user_home("u1")
    host_dir = _resolve_project_dir("/root/0", user_home)
    assert (host_dir / "x.txt").read_text(encoding="utf-8") == "orphan content\n"


class _Upload:
    """最小 UploadFile 替身，只满足 preview_project_import 用到的 .file 接口。"""

    def __init__(self, content: bytes) -> None:
        self.file = io.BytesIO(content)


def test_preview_pairs_workspace_dirs_with_paths_by_precise_mapping() -> None:
    """预览接口返回的 workspace_dirs/workspace_paths 前端是按下标位置一一
    对应读取的（哪个目录名对应哪个原始路径）。这里验证两个数组按
    workspace_dir_names 这份精确映射重新排过、下标严格对应，不是
    "workspace_dirs 按字母序、workspace_paths 按选择顺序"各排各的。
    """
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "多个额外工作空间",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": [
                    "/root/c/foo",
                    "/root/a/bar",
                    "/root/b/baz",
                ],
                "workspace_dir_names": {
                    "/root/c/foo": "0",
                    "/root/a/bar": "1",
                    "/root/b/baz": "2",
                },
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(tar, "export/board_sessions.json", [])
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "project content\n")
        _add_file(tar, "export/workspace_files/0/x.txt", "from c\n")
        _add_file(tar, "export/workspace_files/1/y.txt", "from a\n")
        _add_file(tar, "export/workspace_files/2/z.txt", "from b\n")

    result = preview_project_import(_Upload(buffer.getvalue()))

    pairs = dict(zip(result["workspace_paths"], result["workspace_dirs"]))
    assert pairs == {
        "/root/c/foo": "0",
        "/root/a/bar": "1",
        "/root/b/baz": "2",
    }
    assert len(result["workspace_dirs"]) == len(result["workspace_paths"]) == 3


def test_preview_includes_archived_dir_not_listed_in_manifest() -> None:
    """归档里 workspace_files/ 下实际存在、但 manifest.workspace_paths 没
    登记过的孤儿目录（比如手工拼装或者旧工具生成的归档），真正导入时
    _import_from_tar 一样会把它导进去（默认落到 /root/{dir_name}，参见
    test_import_uses_dir_name_when_original_path_unknown）。预览接口必须
    把这个目录也展示出来，不能让用户在预览界面看不到、导入却悄悄多出一个
    没法重新指定目标路径的目录。
    """
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "带孤儿工作空间目录",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": [],
                "workspace_dir_names": {},
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(tar, "export/board_sessions.json", [])
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "project content\n")
        _add_file(tar, "export/workspace_files/0/x.txt", "orphan content\n")

    result = preview_project_import(_Upload(buffer.getvalue()))

    assert result["workspace_dirs"] == ["0"]
    assert result["workspace_paths"] == ["/root/0"]


def test_import_falls_back_to_basename_matching_without_dir_name_map(
    tmp_path: Path,
) -> None:
    """老归档没有 workspace_dir_names 字段时（用 basename 直接当 dir_name
    打包），仍按 basename 反猜出原始路径 /root/some/extra-dir，没传
    workspace_dir_mapping 时默认落到反猜出来的这个原始路径，而不是丢了
    父目录信息的 /root/extra-dir。"""
    client = _make_client(tmp_path)
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz") as tar:
        _add_json(
            tar,
            "export/manifest.json",
            {
                "version": 1,
                "project": {
                    "name": "老版本归档",
                    "description": "",
                    "workspace_path": "/root/exported-app",
                    "create_mode": "local",
                },
                "workspace_paths": ["/root/some/extra-dir"],
            },
        )
        _add_json(tar, "export/agent_configs.json", [])
        _add_json(tar, "export/board_sessions.json", [])
        _add_json(tar, "export/tasks.json", [])
        _add_json(tar, "export/task_events.json", [])
        _add_file(tar, "export/project_files/app.txt", "project content\n")
        _add_file(tar, "export/workspace_files/extra-dir/c.txt", "legacy content\n")

    response = client.post(
        "/api/agent-board/projects/import",
        headers=_auth(),
        files={
            "file": ("project.tar.gz", buffer.getvalue(), "application/gzip")
        },
        data={"workspace_path": "/root/imported-legacy"},
    )

    assert response.status_code == 200, response.text
    user_home = _resolve_user_home("u1")
    host_dir = _resolve_project_dir("/root/some/extra-dir", user_home)
    assert (host_dir / "c.txt").read_text(encoding="utf-8") == "legacy content\n"
