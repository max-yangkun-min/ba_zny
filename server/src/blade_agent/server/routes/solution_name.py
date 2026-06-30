"""Solution data routes for session sandboxes.

This module contains all solution_generate-specific endpoints and helpers,
separated from skill_editor endpoints in skill_data.py.

Helper functions live in ``_solution_test_session.py``,
``_solution_skill_import.py``, and ``_solution_graph.py`` to stay under the
1500-line limit.
"""

from __future__ import annotations

import io
import logging
import re
import shlex
import shutil
import subprocess
import urllib.parse
import zipfile
from pathlib import Path
from typing import Any

import yaml

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field
from starlette.responses import StreamingResponse

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.host.skills.registry_url import normalized_registry_url, registry_enabled
from blade_agent.server.deps import (
    build_registry_auth_headers,
    get_current_auth,
    get_current_user_id,
    get_engine,
    get_registry_pat_for_user,
    upload_zip_to_registry,
)

from .sessions import _get_owned_session
from ._solution_test_session import (
    build_solution_info_response,
    copy_solution_name_to_test_session,
    load_test_session_solution_only,
    reset_solution_test_state,
    resolve_test_biz_role_id,
    resync_test_session_solution,
)
from ._solution_skill_import import (
    _find_session_container,
    _register_bladehub_skill,
)
from ._solution_graph import (
    build_skill_node,
    extract_skill_references,
    load_solution_root_resources,
)

router = APIRouter(prefix="/api/sessions", tags=["sessions"])

log = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
#  Models
# ---------------------------------------------------------------------------


class SkillAddResourceRequest(BaseModel):
    """Request body for adding a resource to a solution skill."""

    id: str
    name: str
    description: str = ""
    tags: list[str] = Field(default_factory=list)
    type: str
    subtype: str
    config: dict[str, Any] = Field(default_factory=dict)
    driver: str = ""
    official_skill_id: str | None = None
    model_config = {"extra": "allow"}


class SkillDeleteResourceRequest(BaseModel):
    type: str
    subtype: str
    id: str = ""
    name: str = ""


# ---------------------------------------------------------------------------
#  Solution metadata
# ---------------------------------------------------------------------------


@router.get("/{session_id}/check-solution-file")
def check_solution_file(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    solution_file = sandbox / "solution_name" / "solution.yaml"
    return {"exists": solution_file.exists() and solution_file.is_file()}


@router.get("/{session_id}/solution-info")
def get_solution_info(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """Return solution_name metadata and linked test session id when present."""
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    return build_solution_info_response(sandbox)


# ---------------------------------------------------------------------------
#  Solution packaging (zip export for sharing)
# ---------------------------------------------------------------------------


_SOLUTION_PACKAGE_EXCLUDED_DIRS = frozenset({
    "__pycache__",
    ".git",
    ".agent",
    ".venv",
    "venv",
    "node_modules",
})
_SOLUTION_PACKAGE_EXCLUDED_FILES = frozenset({
    ".skill_id",
    ".env",
    ".DS_Store",
})

# skill_registry 的 solution_name 校验规则（solutions.py:52）。不匹配就直接
# 拒发布,提示用户改 id。
_SOLUTION_NAME_RE = re.compile(r"^[A-Za-z0-9][\w.-]*$")
# solution.yaml 占位文本 —— 跟 skill-publish 一样,占位状态禁止发布。
_SOLUTION_PLACEHOLDER_MARKERS = ("待完善", "（待完善）")


def _resolve_session_solution_name(session_id: str, user_id: str) -> tuple[Any, Path]:
    """校验 session 归属 + solution_name 存在,返回 (engine, solution_name_dir)。"""
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    solution_name_dir = sandbox / "solution_name"
    if not solution_name_dir.exists() or not solution_name_dir.is_dir():
        raise HTTPException(400, "solution_name directory not found")
    solution_yaml = solution_name_dir / "solution.yaml"
    if not solution_yaml.is_file():
        raise HTTPException(400, "solution.yaml not found in solution_name")
    return engine, solution_name_dir


def _load_solution_yaml(solution_name_dir: Path) -> dict[str, Any]:
    """读并解析 solution.yaml,失败抛 400。"""
    solution_yaml = solution_name_dir / "solution.yaml"
    try:
        raw = yaml.safe_load(solution_yaml.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as exc:
        raise HTTPException(400, f"failed to parse solution.yaml: {exc}") from exc
    if not isinstance(raw, dict):
        raise HTTPException(400, "solution.yaml must be a mapping")
    return raw


def _build_solution_zip_bytes(
    solution_name_dir: Path, solution_id: str
) -> bytes:
    """把 solution_name/ 打成 zip,内部根目录 = solution_id。返回 zip 字节。"""
    if not _SOLUTION_NAME_RE.match(solution_id):
        raise ValueError(
            f"invalid solution_id for zip archive: {solution_id!r}"
        )
    buf = io.BytesIO()
    solution_name_dir = solution_name_dir.resolve()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for file_path in sorted(solution_name_dir.rglob("*")):
            # 跳过软链：避免 solution_name 里塞一个指向宿主文件的软链，
            # 把 /workspace 或 .env 等敏感文件塞进 zip。
            if file_path.is_symlink():
                continue
            if not file_path.is_file():
                continue
            # 防御性：即使 rglob 也会包含符号链接解析后的路径，
            # 这里再确认每个解析后的实路径都在 solution_name_dir 内。
            try:
                real_path = file_path.resolve(strict=True)
                real_path.relative_to(solution_name_dir)
            except (OSError, ValueError):
                continue
            rel = file_path.relative_to(solution_name_dir)
            if any(part in _SOLUTION_PACKAGE_EXCLUDED_DIRS for part in rel.parts):
                continue
            if rel.name in _SOLUTION_PACKAGE_EXCLUDED_FILES:
                continue
            # 防御 zip entry 路径遍历：禁用绝对路径 / 父目录引用。
            rel_posix = rel.as_posix()
            if rel_posix.startswith("/") or ".." in Path(rel_posix).parts:
                continue
            zf.write(file_path, f"{solution_id}/{rel_posix}")
    return buf.getvalue()


@router.post("/{session_id}/solution-package")
def solution_package(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> StreamingResponse:
    """把当前会话编辑中的 solution_name/ 打成 zip 流式返回。

    zip 内部根目录 = ``solution.yaml`` 里的 ``id``(不是 ``solution_name/``),
    这样接收方解压后可以直接放到 ``host/solutions/builtin/<id>/`` 下当 builtin
    使用。文件名形如 ``<name>-<version>.zip``(中文友好名优先,缺失退到 id)。

    不做严格校验:编辑中的 solution 经常是"草稿状态"(比如还没填 role.yaml),
    严格加载会直接 422。这里只读 manifest 拿到 id/version/name,实际内容不做审查,
    接收方导入时由 ``SolutionRegistry._load_solution`` 严格校验。
    """
    _, solution_name_dir = _resolve_session_solution_name(session_id, user_id)
    raw = _load_solution_yaml(solution_name_dir)

    solution_id = str(raw.get("id") or "").strip()
    if not solution_id:
        raise HTTPException(400, "solution.yaml missing required field: id")
    solution_version = str(raw.get("version") or "0.1.0").strip() or "0.1.0"
    # 文件名优先用 solution.yaml 的 ``name``(中文友好名),缺失才退到 ``id``。
    # Windows 文件名禁 \ / : * ? " < > |,这里全部替换成 _ 避免下载后落盘失败。
    display_name = str(raw.get("name") or "").strip() or solution_id
    safe_display = "".join(
        ch if ch not in r'\/:*?"<>|' else "_" for ch in display_name
    ).strip() or solution_id

    payload = _build_solution_zip_bytes(solution_name_dir, solution_id)

    raw_name = f"{safe_display}-{solution_version}.zip"
    safe_name = raw_name.encode("ascii", "replace").decode("ascii")
    utf8_name = urllib.parse.quote(raw_name)
    return StreamingResponse(
        io.BytesIO(payload),
        media_type="application/zip",
        headers={
            "Content-Disposition": (
                f'attachment; filename="{safe_name}"; '
                f"filename*=UTF-8''{utf8_name}"
            ),
            "Content-Length": str(len(payload)),
        },
    )


# ---------------------------------------------------------------------------
#  Solution publish (upload to skill registry / store)
# ---------------------------------------------------------------------------


class SolutionPublishRequest(BaseModel):
    org: str
    name: str
    overwrite: bool = True


def _validate_publishable_solution_metadata(raw: dict[str, Any]) -> tuple[str, str, str]:
    """校验 solution.yaml 占位状态,返回 (id, version, display_name)。"""
    solution_id = str(raw.get("id") or "").strip()
    if not solution_id:
        raise HTTPException(400, "solution.yaml missing required field: id")
    solution_version = str(raw.get("version") or "0.1.0").strip() or "0.1.0"
    display_name = str(raw.get("name") or "").strip()

    if not display_name or any(m in display_name for m in _SOLUTION_PLACEHOLDER_MARKERS):
        raise HTTPException(400, "Solution 名称仍是占位内容，请先完善后再发布")
    description = str(raw.get("description") or "").strip()
    if not description or any(m in description for m in _SOLUTION_PLACEHOLDER_MARKERS):
        raise HTTPException(400, "Solution 描述仍是占位内容，请先完善后再发布")
    return solution_id, solution_version, display_name


@router.post("/{session_id}/solution-publish")
async def solution_publish(
    session_id: str,
    body: SolutionPublishRequest,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, Any]:
    """把编辑中的 solution_name/ 打 zip 后上传到 skill_registry 的商店。

    跟 skill-publish 同款 proxy 模式:blade-agent 后端读 manifest → 打 zip →
    POST 到 ``{SKILL_REGISTRY_URL}/api/solutions/{org}/{name}``,把结果透传。
    """
    registry_url = normalized_registry_url()
    if not registry_enabled(registry_url):
        raise HTTPException(503, "skill registry disabled")

    # skill_registry 的 solution_name 必须 ASCII 兼容:跟它自己的校验一致
    # (skill_registry/solutions/routers/solutions.py:52),否则那边会 400。
    if not _SOLUTION_NAME_RE.match(body.name):
        raise HTTPException(
            400,
            f"Solution 名称 {body.name!r} 不合法,只能用英文、数字、._- 且以字母/数字开头",
        )

    _, solution_name_dir = _resolve_session_solution_name(session_id, auth_user.user_id)
    raw = _load_solution_yaml(solution_name_dir)
    solution_id, _, _ = _validate_publishable_solution_metadata(raw)

    payload = _build_solution_zip_bytes(solution_name_dir, solution_id)
    request_headers = build_registry_auth_headers(auth_user)
    upload_url = f"{registry_url}/api/solutions/{body.org}/{body.name}"
    upload_result = await upload_zip_to_registry(
        upload_url,
        payload=payload,
        filename=f"{solution_id}.zip",
        headers=request_headers,
        params={"overwrite": "true" if body.overwrite else "false"},
        auth_user=auth_user,
        unauthenticated_message="Solution 发布需要 Casdoor 登录后才能访问商店",
        item_label="solution",
    )

    return {
        "success": True,
        "solution_id": f"{body.org}/{body.name}",
        "message": upload_result.get("message", "ok"),
    }


# ---------------------------------------------------------------------------
#  Solution register (copy to builtin/ for local discovery)
# ---------------------------------------------------------------------------


@router.post("/{session_id}/solution-register")
def solution_register(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, Any]:
    """把编辑中的 solution 注册到 builtin/ 目录，立即在 /solutions 页面可见。

    1. 读取 solution.yaml 的 id 和 name
    2. 整包复制到 ``builtin/<id>/``（目录名必须是 id，因为严格加载器要求一致）
    3. 用 ``load_from_dir`` 注册到 engine 的内存 registry
    4. 返回 name（中文名）供前端展示

    不需要重启服务，注册后立即在 ``/api/solutions`` 中可见。
    """

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    source_dir = sandbox / "solution_name"

    if not source_dir.exists() or not source_dir.is_dir():
        raise HTTPException(400, "solution_name directory not found in session")

    raw = _load_solution_yaml(source_dir)
    solution_id = str(raw.get("id") or "").strip()
    solution_name = str(raw.get("name") or solution_id)
    if not solution_id:
        raise HTTPException(400, "solution.yaml missing required field: id")
    # solution_id 会直接拼到 builtin 路径后面做 shutil.rmtree / copytree,
    # 必须先校验只允许安全字符,防止 ``../shared`` 这类输入逃出 builtin 目录。
    if not _SOLUTION_NAME_RE.match(solution_id):
        raise HTTPException(
            400,
            f"invalid solution id {solution_id!r}: must match {_SOLUTION_NAME_RE.pattern}",
        )

    # 解析 builtin 目录路径（跟 scan_builtin 一致）
    import importlib.resources as resources
    import blade_agent.host.solutions as solutions_pkg
    builtin_root = resources.files(solutions_pkg).joinpath("builtin")
    with resources.as_file(builtin_root) as root:
        builtin_root_resolved = Path(root).resolve()
        target_dir = (Path(root) / solution_id).resolve()
        # 防御性二次校验:即使校验过 solution_id 格式,也用 resolve 后
        # 的实路径确认 target_dir 真的落在 builtin 根目录之内。
        try:
            target_dir.relative_to(builtin_root_resolved)
        except ValueError:
            raise HTTPException(
                400,
                f"solution id {solution_id!r} resolves outside builtin root",
            )

        # 如果目标已存在，先删掉再复制（覆盖注册）
        if target_dir.exists():
            shutil.rmtree(target_dir)

        # symlinks=True 保留软链而不是跟随:用户编辑中的 solution_name
        # 可能塞一个软链指向 host 敏感文件(如 /workspace/.../.env),
        # 默认 copytree 会跟随并把目标内容写进 builtin,造成持久化的
        # server-side 文件泄露。保留为软链后,任何走 builtin 目录读文件的
        # 调用方都需要自己决定要不要 resolve,这里至少不主动把数据落盘。
        shutil.copytree(source_dir, target_dir, symlinks=True)

        # 注册到 engine 的 registry，使其立即可见
        try:
            engine.solution_registry.load_from_dir(
                target_dir, skill_registry=engine.skill_registry
            )
        except Exception as exc:
            # 严格加载失败时回退到 lenient 加载
            log.warning(
                "strict load_from_dir failed for registered solution %s: %s; "
                "trying lenient",
                solution_id, exc,
            )
            from blade_agent.host.solutions.user_solution import (
                load_user_solution_lenient,
            )
            solution = load_user_solution_lenient(target_dir)
            if solution is None:
                raise HTTPException(
                    400,
                    f"failed to load solution {solution_id!r} after copy",
                ) from exc
            engine.solution_registry.register(solution)

    return {
        "success": True,
        "solution_id": solution_id,
        "solution_name": solution_name,
        "message": f"Solution「{solution_name}」已注册到本地",
    }


# ---------------------------------------------------------------------------
#  Solution test session API
# ---------------------------------------------------------------------------


@router.post("/{session_id}/create-solution-test-session")
def create_solution_test_session(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """创建一个跟正常 solution 完全等价的"临时"测试会话。

    关键原则：test session 就是临时跑的 solution——agent 不应该知道自己
    是在 test,只应该知道自己就是那个 solution。整条调用链跟正常打开
    一个 Solution 页面完全一致:

    1. 加载用户编辑的 Solution(严格加载失败时回退到宽松加载),不写全局
       registry。改通过 ``engine.create_session(..., session_solution=solution)``
       把草稿挂到 test session 的 session-local 字典,跟其他用户的 draft
       / builtin 隔离。
    2. 用 ``engine.create_session(solution_id=..., biz_role_id=...)`` 建
       test session,让 engine 自己跑完整套 setup:
       - 写 session-setup snapshot
       - 同步 Solution 的 skills 到 test session 的 ``~/.agents/skills/``
       - 跑 Solution 的 init 脚本
    3. 用 ``pre_workspace_hook`` 在 engine 跑 setup 之前把用户最新编辑的
       ``solution_name/`` 复制到 test session 的工作区,确保 engine 看到的
       是用户当前编辑的版本而不是 init 脚本的默认输出

    body 字段:
    - ``biz_role_id``: 可选;未传时默认取第一个角色。多角色 solution 建议显式传。
    """
    requested_biz_role_id = (
        body.get("biz_role_id") if isinstance(body, dict) else None
    )
    if isinstance(requested_biz_role_id, str):
        requested_biz_role_id = requested_biz_role_id.strip() or None

    source_session_id = session_id
    engine = get_engine()
    _get_owned_session(engine, source_session_id, user_id)

    try:
        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        source_solution_dir = source_sandbox / "solution_name"
        if not source_solution_dir.exists() or not source_solution_dir.is_dir():
            raise HTTPException(400, "solution_name/ not found in source session")

        # 1. 加载 Solution(不写全局 registry)。改用 session_solution= 参数把
        # 草稿挂到新 test session 的 session-local 字典,绕过
        # engine.create_session 内部 reload_solution_registry() 丢掉草稿的
        # 边界,也避免用户的草稿进全局 registry 撞 builtin / 别人的 draft。
        solution = load_test_session_solution_only(
            engine=engine, source_sandbox=source_sandbox
        )
        if solution is None:
            raise HTTPException(400, "failed to load solution from solution_name/")

        biz_role_id = resolve_test_biz_role_id(
            engine, solution, requested_biz_role_id
        )

        # 2. pre_workspace_hook:在 engine 写任何文件之前,把用户最新编辑的
        # solution_name/ 整包复制到 test session 工作区。init 脚本的默认
        # 输出(如果有)会被这一步覆盖。
        def copy_solution_name_before_setup(
            test_session_id: str, user_workspace: Path
        ) -> None:
            test_sandbox = engine.get_session_sandbox(test_session_id).resolve()
            copy_solution_name_to_test_session(
                source_sandbox=source_sandbox,
                test_sandbox=test_sandbox,
            )

        # 3. 直接走 engine 的标准 solution-bound 流程:
        # - 写 session-setup snapshot(里面装 AGENTS.md.j2 的 prompt)
        # - sync_solution_skills 把 Solution 的 skill 复制到 test session
        # - _run_solution_init 跑 Solution 的 init 脚本
        # session_solution 走 session-local lookup,reload 不会丢。
        test_session_id = engine.create_session(
            intent=f"Solution Test for {source_session_id}",
            user_id=user_id,
            solution_id=solution.id,
            biz_role_id=biz_role_id,
            pre_workspace_hook=copy_solution_name_before_setup,
            session_solution=solution,
        )

        # 重要：engine.create_session() 内部会执行 Solution 的 init/run.sh，
        # 该脚本会创建 solution_name/ 目录并写入初始模板文件。这会把
        # pre_workspace_hook 刚刚复制过来的用户编辑内容覆盖掉。
        # 所以这里必须在 init 脚本执行完之后，再把用户编辑的 solution_name/
        # 复制一遍，确保测试会话看到的是用户当前编辑的版本。
        copy_solution_name_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=engine.get_session_sandbox(test_session_id).resolve(),
        )

        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "SOLUTION_TEST_SESSION_ID").write_text(test_session_id, encoding="utf-8")
        if biz_role_id:
            (agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID").write_text(biz_role_id, encoding="utf-8")
        else:
            role_file = agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID"
            if role_file.exists():
                role_file.unlink()
        return {"test_session_id": test_session_id}
    except HTTPException:
        raise
    except Exception as exc:
        log.error("Failed to create solution test session: %s", exc)
        raise HTTPException(500, f"Failed to create solution test session: {exc}") from exc


@router.post("/{session_id}/reset-solution-test")
def reset_solution_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    source_session_id = body.get("source_session_id")
    if source_session_id:
        _get_owned_session(engine, source_session_id, user_id)

    # 如果传了新的 biz_role_id，覆盖保存的文件
    new_role_id = body.get("biz_role_id")
    if isinstance(new_role_id, str) and new_role_id.strip() and source_session_id:
        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID").write_text(
            new_role_id.strip(), encoding="utf-8"
        )

    success = reset_solution_test_state(engine, session_id)
    if success and source_session_id:
        source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
        test_sandbox = engine.get_session_sandbox(session_id).resolve()
        success = copy_solution_name_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=test_sandbox,
        )
        if success:
            resync_test_session_solution(
                engine=engine,
                test_session_id=session_id,
                source_sandbox=source_sandbox,
            )
    return {"success": success}


@router.post("/{session_id}/init-solution-test")
def init_solution_test(
    session_id: str,
    body: dict,
    user_id: str = Depends(get_current_user_id),
) -> dict[str, bool]:
    source_session_id = body.get("source_session_id")
    if not source_session_id:
        raise HTTPException(400, "source_session_id required")

    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    _get_owned_session(engine, source_session_id, user_id)
    source_sandbox = engine.get_session_sandbox(source_session_id).resolve()
    test_sandbox = engine.get_session_sandbox(session_id).resolve()

    # 如果传了新的 biz_role_id，覆盖保存的文件
    new_role_id = body.get("biz_role_id")
    if isinstance(new_role_id, str) and new_role_id.strip():
        agent_dir = source_sandbox / ".agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        (agent_dir / "SOLUTION_TEST_BIZ_ROLE_ID").write_text(
            new_role_id.strip(), encoding="utf-8"
        )

    try:
        success = copy_solution_name_to_test_session(
            source_sandbox=source_sandbox,
            test_sandbox=test_sandbox,
        )
        if success:
            resync_test_session_solution(
                engine=engine,
                test_session_id=session_id,
                source_sandbox=source_sandbox,
            )
        return {"success": success}
    except Exception as exc:
        log.error("Failed to init solution test: %s", exc)
        return {"success": False}


# ---------------------------------------------------------------------------
#  Skill import API (writes to solution_name/skills/ via docker exec)
# ---------------------------------------------------------------------------


@router.post("/{session_id}/solution-import-skill")
def solution_import_skill(
    session_id: str,
    body: dict,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    """从 BladeHub (skill_registry) 导入一个 skill 到 solution_name/skills/。

    跟旧版差异：以前写到 sandbox/skill_data/（一个临时位），现在直接注册到
    Solution 标准目录 solution_name/skills/<display_name>/，跟用户手工
    写的 skill 路径一致，方便后续 Solution 制作时使用。

    文件夹名用 display_name（中文名），跟 BladeHub 列表里展示的标题一致。

    实现要点：``solution_name/skills/`` 是 solution 初始化脚本在 docker 容器里
    以 root 身份创建的，host 用户 (xiangyahaian) 没有写权限。所以下载到 host
    上的 ``.tmp_skills/`` 后，**必须**用 docker exec 在容器里以 root 身份
    把目录搬到 solution_name/skills/。
    """
    from blade_agent.host.skills import SKILL_ID_FILENAME

    skill_id = body.get("skill_id") or body.get("skill_name")
    if not skill_id:
        raise HTTPException(400, "skill_id required")

    engine = get_engine()
    user_id = auth_user.user_id
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    tmp_root = sandbox / ".tmp_skills"

    try:
        resolved = engine.skill_registry.resolve_skill(
            skill_id,
            tmp_root,
            registry_token=get_registry_pat_for_user(auth_user.user_id, bearer_token=auth_user.token),
        )
        if not resolved:
            raise HTTPException(404, f"Skill '{skill_id}' not found")

        # 解析到磁盘的临时目录后，搬到 solution_name/skills/<display_name>/
        resolved_dir = (tmp_root / resolved.dir_name).resolve()
        if not resolved_dir.exists():
            raise HTTPException(500, f"Resolved skill directory missing: {resolved_dir}")

        # 注册代码：把 BladeHub 格式转换为 Solution 标准（在 mv 进
        # solution_name/skills/ 之前做），改完以后再交给 docker exec 搬过去。
        import_report = _register_bladehub_skill(resolved_dir, resolved)

        # 文件夹名优先用中文 display_name（跟 BladeHub 列表一致），
        # 退到 dir_name（拼音 slug），最后用 skill_id 的最后一段。
        folder_name = (
            (resolved.display_name or "").strip()
            or resolved.dir_name
            or (resolved.skill_id or skill_id).rsplit("/", 1)[-1]
        )
        # 文件系统安全：禁掉路径分隔符和控制字符
        invalid_chars = '/\\<>:"|?*'
        safe_folder = "".join(
            ch for ch in folder_name if ch not in invalid_chars and ch != "\x00"
        ).strip() or resolved.dir_name

        # 找到 mount 了该 session workspace 的容器。
        # 容器名形如 blade-<session_id>-default-<hash>，可能多个，我们
        # 用 docker inspect 找那个 mount 了 session workspace 的。
        container = _find_session_container(sandbox)
        if container is None:
            raise HTTPException(
                500,
                f"No running docker container found for session {session_id}. "
                "请先在会话里发一条消息让沙盒起来再导入。",
            )

        # 在容器里以 root 身份执行：
        # 1) 确保 solution_name/skills/ 存在（可能未初始化）
        # 2) 删旧的目标目录（如果有）
        # 3) mv 临时目录到 solution_name/skills/<safe_folder>
        # 4) 写 .skill_id 文件
        # 5) 只删当前 skill 的临时目录，不动 .tmp_skills 里其他内容
        resolved_skill_id = resolved.skill_id or skill_id
        bash_script = (
            f"set -e; "
            f"mkdir -p 'solution_name/skills'; "
            f"rm -rf {shlex.quote(f'solution_name/skills/{safe_folder}')}; "
            f"mv {shlex.quote(f'.tmp_skills/{resolved.dir_name}')} "
            f"   {shlex.quote(f'solution_name/skills/{safe_folder}')}; "
            f"printf '%s' {shlex.quote(resolved_skill_id)} "
            f"> {shlex.quote(f'solution_name/skills/{safe_folder}/{SKILL_ID_FILENAME}')}; "
            f"rm -rf {shlex.quote(f'.tmp_skills/{resolved.dir_name}')}; "
            f"echo OK"
        ).encode("utf-8")

        proc = subprocess.run(
            ["docker", "exec", container, "sh", "-c", bash_script.decode("utf-8")],
            capture_output=True,
            timeout=60,
        )
        if proc.returncode != 0:
            log.error(
                "docker exec failed for skill import: container=%s stderr=%s",
                container,
                proc.stderr.decode("utf-8", errors="replace"),
            )
            raise HTTPException(
                500,
                f"Failed to move skill into solution_name/skills/ inside container: "
                f"{proc.stderr.decode('utf-8', errors='replace').strip() or proc.stdout.decode('utf-8', errors='replace').strip()}",
            )

        log.info(
            "Imported skill from registry: %s → solution_name/skills/%s (via %s)",
            resolved_skill_id,
            safe_folder,
            container,
        )

        return {
            "success": True,
            "skill_id": resolved_skill_id,
            "display_name": resolved.display_name,
            "dir_name": safe_folder,
            "target_path": f"solution_name/skills/{safe_folder}",
            "description": resolved.description,
            # 注册审计报告（前端可以展示给用户看）
            "normalizations": import_report.get("normalizations", []),
            "warnings": import_report.get("warnings", []),
            "preserved_extras": import_report.get("preserved_extras", []),
            "source_version": import_report.get("source_version", ""),
            # 机器可读的结构化注册元数据（写在 registration.json 里）
            "registration": import_report.get("registration", {}),
            "report_path": f"solution_name/skills/{safe_folder}/_import_report.json",
            "registration_path": f"solution_name/skills/{safe_folder}/registration.json",
        }
    except HTTPException:
        raise
    except Exception as exc:
        log.error("Failed to init skill from registry: %s", exc)
        raise HTTPException(500, f"Failed to init skill from registry: {exc}") from exc


@router.post("/{session_id}/solution-cancel-import")
def solution_cancel_import(
    session_id: str,
    body: dict,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    """撤销刚导入的 skill——把 solution_name/skills/<dir_name>/ 整个删掉。

    跟普通 DELETE /files 不同点：``solution_name/skills/`` 是 container 里的
    root-owned 目录，host 用户没写权限，所以得用 docker exec 在容器里删。
    """
    dir_name = body.get("dir_name") or body.get("skill_id")
    if not dir_name:
        raise HTTPException(400, "dir_name required")

    engine = get_engine()
    user_id = auth_user.user_id
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()

    # 路径安全检查:只允许 solution_name/skills/<dir_name>。
    # 名称里允许带点(比如 "Node.js"、"v1.0" 这种合法的 hub skill 名),
    # 只拒绝路径分隔符和控制字符,以及 "." / ".." 这类路径段。
    invalid_chars = '/\\<>"|?*'
    if not dir_name or "\x00" in dir_name or any(ch in invalid_chars for ch in dir_name):
        raise HTTPException(400, "invalid dir_name")
    if dir_name in (".", ".."):
        raise HTTPException(400, "invalid dir_name")
    safe_dir = dir_name

    container = _find_session_container(sandbox)
    if container is None:
        raise HTTPException(500, f"No running docker container for session {session_id}")

    bash_script = (
        f"set -e; "
        f"if [ -d {shlex.quote(f'solution_name/skills/{safe_dir}')} ]; then "
        f"  rm -rf {shlex.quote(f'solution_name/skills/{safe_dir}')}; "
        f"  echo DELETED; "
        f"else "
        f"  echo NOT_FOUND; "
        f"fi"
    )

    try:
        proc = subprocess.run(
            ["docker", "exec", container, "sh", "-c", bash_script],
            capture_output=True,
            timeout=30,
        )
        output = proc.stdout.decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            log.error("docker exec failed for cancel import: %s", proc.stderr.decode("utf-8", errors="replace"))
            raise HTTPException(500, "Failed to cancel import inside container")
        deleted = "DELETED" in output
        log.info(
            "Cancelled skill import: dir=%s container=%s deleted=%s",
            safe_dir,
            container,
            deleted,
        )
        return {
            "success": True,
            "dir_name": safe_dir,
            "deleted": deleted,
        }
    except HTTPException:
        raise
    except Exception as exc:
        log.error("Failed to cancel skill import: %s", exc)
        raise HTTPException(500, f"Failed to cancel skill import: {exc}") from exc


# ---------------------------------------------------------------------------
#  Solution delete skill (docker exec for root-owned dirs)
# ---------------------------------------------------------------------------


@router.post("/{session_id}/solution-delete-skill")
def solution_delete_skill(
    session_id: str,
    body: dict,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
) -> dict:
    """删除 solution_name/skills/<dir_name>/ 整个目录。

    ``solution_name/skills/`` 是容器内 root 创建的，host 用户没有写权限，
    通用 DELETE /files/ 端点删不掉（文件能删但 rmdir 失败）。
    必须用 docker exec 在容器内以 root 执行 rm -rf。
    """
    dir_name = body.get("dir_name") or body.get("skill_id")
    if not dir_name:
        raise HTTPException(400, "dir_name required")

    engine = get_engine()
    user_id = auth_user.user_id
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()

    # 路径安全检查:只允许 solution_name/skills/<dir_name>。
    # 名称里允许带点(比如 "Node.js"、"v1.0" 这种合法的 hub skill 名),
    # 只拒绝路径分隔符和控制字符,以及 "." / ".." 这类路径段。
    invalid_chars = '/\\<>"|?*'
    if not dir_name or "\x00" in dir_name or any(ch in invalid_chars for ch in dir_name):
        raise HTTPException(400, "invalid dir_name")
    if dir_name in (".", ".."):
        raise HTTPException(400, "invalid dir_name")
    safe_dir = dir_name

    container = _find_session_container(sandbox)
    if container is None:
        raise HTTPException(500, f"No running docker container for session {session_id}")

    bash_script = (
        f"set -e; "
        f"if [ -d {shlex.quote(f'solution_name/skills/{safe_dir}')} ]; then "
        f"  rm -rf {shlex.quote(f'solution_name/skills/{safe_dir}')}; "
        f"  echo DELETED; "
        f"else "
        f"  echo NOT_FOUND; "
        f"fi"
    )

    try:
        proc = subprocess.run(
            ["docker", "exec", container, "sh", "-c", bash_script],
            capture_output=True,
            timeout=30,
        )
        output = proc.stdout.decode("utf-8", errors="replace").strip()
        if proc.returncode != 0:
            log.error(
                "docker exec failed for solution delete skill: stderr=%s",
                proc.stderr.decode("utf-8", errors="replace"),
            )
            raise HTTPException(500, "Failed to delete skill directory inside container")
        deleted = "DELETED" in output
        if not deleted:
            raise HTTPException(404, f"Skill directory '{safe_dir}' not found")
        log.info(
            "Deleted solution skill: dir=%s session=%s container=%s",
            safe_dir,
            session_id,
            container,
        )
        return {"success": True, "dir_name": safe_dir, "deleted": True}
    except HTTPException:
        raise
    except subprocess.TimeoutExpired:
        raise HTTPException(504, "Docker exec timed out")
    except Exception as exc:
        log.error("Failed to delete solution skill: %s", exc)
        raise HTTPException(500, f"Failed to delete solution skill: {exc}") from exc


# ---------------------------------------------------------------------------
#  Solution relationship graph (legacy endpoint, kept for compatibility)
# ---------------------------------------------------------------------------


@router.get("/{session_id}/solution-relationship-graph")
def get_solution_relationship_graph(
    session_id: str,
    user_id: str = Depends(get_current_user_id),
) -> dict:
    """返回 Solution 的完整关系图谱数据。

    包括:
    - solution: 元信息
    - roles: 每个角色的 id、name、description、prompt 摘要
    - skills: 每个技能的 id、name、description、summary、工具列表
    - resources: solution 根目录 data/、resource/、references/ 下的文件
    - relationships: 角色→技能、solution→资源 等关联关系
    """
    engine = get_engine()
    _get_owned_session(engine, session_id, user_id)
    sandbox = engine.get_session_sandbox(session_id).resolve()
    solution_dir = sandbox / "solution_name"

    if not solution_dir.exists() or not solution_dir.is_dir():
        return {"solution": {}, "roles": [], "skills": [], "resources": [], "relationships": []}

    # 1. 读 solution.yaml
    solution_yaml = solution_dir / "solution.yaml"
    solution: dict[str, Any] = {}
    if solution_yaml.exists():
        try:
            solution = yaml.safe_load(solution_yaml.read_text(encoding="utf-8")) or {}
        except Exception as exc:
            log.warning("failed to parse solution.yaml: %s", exc)

    solution_id = str(solution.get("id") or "")
    solution_name = str(solution.get("name") or "")
    solution_desc = str(solution.get("description") or "")

    # 2. 读 roles/
    roles_dir = solution_dir / "roles"
    roles: list[dict[str, Any]] = []
    role_manifest_ids: list[str] = []

    if roles_dir.exists() and roles_dir.is_dir():
        for role_dir in sorted(roles_dir.iterdir()):
            if not role_dir.is_dir():
                continue
            role_yaml_file = role_dir / "role.yaml"
            if not role_yaml_file.exists():
                continue
            try:
                role_raw = yaml.safe_load(role_yaml_file.read_text(encoding="utf-8"))
            except Exception:
                role_raw = {}
            if not isinstance(role_raw, dict):
                continue
            role_id = str(role_raw.get("id") or role_dir.name)
            role_manifest_ids.append(role_id)

            # 读 AGENTS.md.j2 提取摘要
            prompt_path = role_dir / "AGENTS.md.j2"
            prompt_summary = ""
            prompt_full = ""
            # 跟 _read_resource_file_content / user_solution 一致:跳过 symlink
            # 防止用户塞一个 AGENTS.md.j2 -> /workspace/.env 把 host 敏感
            # 文件读进 relationship graph payload。
            if prompt_path.is_file() and not prompt_path.is_symlink():
                try:
                    prompt_path.resolve(strict=True).relative_to(sandbox.resolve())
                except (OSError, ValueError):
                    pass
                else:
                    try:
                        prompt_full = prompt_path.read_text(encoding="utf-8")
                    except OSError:
                        prompt_full = ""
            if prompt_full:
                try:
                    lines = prompt_full.strip().splitlines()
                    # 去掉 frontmatter 和空行，取前 10 行有意义的内容作为摘要
                    content_lines = [
                        line for line in lines
                        if not line.startswith("---") and not line.startswith("{{")
                        and line.strip()
                    ]
                    prompt_summary = "\n".join(content_lines[:10])[:300]
                except Exception:
                    pass

            roles.append({
                "id": role_id,
                "name": str(role_raw.get("name") or role_id),
                "description": str(role_raw.get("description") or ""),
                "initial_message": str(role_raw.get("initial_message") or ""),
                "local_skills": role_raw.get("local_skills") or [],
                "imported_skills": role_raw.get("imported_skills") or [],
                "prompt_summary": prompt_summary,
                "prompt_full": prompt_full,
                "has_prompt": bool(prompt_full.strip()),
            })

    # 如果 solution.yaml 里有 roles 列表但没找到 role.yaml，用角色名兜底
    raw_role_ids = solution.get("roles") or []
    for raw_role in raw_role_ids:
        if isinstance(raw_role, dict):
            rid = raw_role.get("id", "")
        elif isinstance(raw_role, str):
            rid = raw_role
        else:
            continue
        if rid and rid not in {r["id"] for r in roles}:
            roles.append({
                "id": rid,
                "name": rid,
                "description": "",
                "initial_message": "",
                "local_skills": [],
                "imported_skills": [],
                "prompt_summary": "",
                "prompt_full": "",
                "has_prompt": False,
            })

    # 3. 读 skills/ —— 使用 build_skill_node 提取每个 skill 的完整元数据
    skills_dir = solution_dir / "skills"
    skills: list[dict[str, Any]] = []
    skill_map: dict[str, int] = {}

    if skills_dir.exists() and skills_dir.is_dir():
        for skill_dir in sorted(skills_dir.iterdir()):
            if not skill_dir.is_dir():
                continue
            node = build_skill_node(skill_dir, skills_dir)
            if node is None:
                continue
            skill_map[node["id"]] = len(skills)
            skills.append(node)

    # 4. 读 resources：仅 solution 根目录 data/、resource/、references/
    resources = load_solution_root_resources(solution_dir)

    # 5. 构建 relationships
    relationships: list[dict[str, Any]] = []

    # 角色 → 技能
    # - 显式: role.yaml 的 local_skills/imported_skills
    # - 隐式: 若角色未显式声明，则默认"所有角色可见所有 skills"（用 dashed 边表示）
    all_skill_ids_in_solution = [s.get("id") for s in skills if s.get("id")]
    for role in roles:
        explicit_ids = list(role.get("local_skills") or []) + list(role.get("imported_skills") or [])
        explicit_ids = [str(x).strip() for x in explicit_ids if str(x).strip()]
        if explicit_ids:
            for sid in explicit_ids:
                if sid in skill_map:
                    relationships.append({
                        "source_type": "role",
                        "source_id": role["id"],
                        "target_type": "skill",
                        "target_id": sid,
                        "relation": "uses_explicit",
                        "implicit": False,
                    })
        else:
            for sid in all_skill_ids_in_solution:
                if sid in skill_map:
                    relationships.append({
                        "source_type": "role",
                        "source_id": role["id"],
                        "target_type": "skill",
                        "target_id": sid,
                        "relation": "uses",
                        "implicit": True,
                    })

    # 技能 → 资源（若 SKILL.md 正文引用了根目录资源路径）
    skill_resource_pairs: set[tuple[str, str]] = set()
    for skill in skills:
        sid = str(skill.get("id") or "").strip()
        body = str(skill.get("_raw_body") or "")
        if not sid or not body:
            continue
        for res in resources:
            rid = str(res.get("id") or "")
            file_path = str(res.get("file_path") or rid)
            if not rid:
                continue
            if file_path in body or rid in body or f"/{file_path}" in body:
                pair = (sid, rid)
                if pair in skill_resource_pairs:
                    continue
                skill_resource_pairs.add(pair)
                relationships.append({
                    "source_type": "skill",
                    "source_id": sid,
                    "target_type": "resource",
                    "target_id": rid,
                    "relation": "references",
                })

    # solution → resource（根目录资源归属 Solution）
    solution_node_id = solution_id or solution_name or "solution"
    for res in resources:
        rid = str(res.get("id") or "").strip()
        if not rid:
            continue
        relationships.append({
            "source_type": "solution",
            "source_id": solution_node_id,
            "target_type": "resource",
            "target_id": rid,
            "relation": "contains",
        })

    # 技能 → 技能（引用/调用）
    skill_id_set = set(skill_map.keys())
    for skill in skills:
        sid = str(skill.get("id") or "").strip()
        body = str(skill.get("_raw_body") or "")
        if not sid or not body:
            continue
        for ref in extract_skill_references(body):
            # 只画"当前 Solution 内存在的 skill"的引用，避免一堆悬空节点
            if ref in skill_id_set and ref != sid:
                relationships.append({
                    "source_type": "skill",
                    "source_id": sid,
                    "target_type": "skill",
                    "target_id": ref,
                    "relation": "references",
                })

    # solution → role (所有在 solution.yaml 里声明的角色)
    for role in roles:
        relationships.append({
            "source_type": "solution",
            "source_id": solution_id or solution_name,
            "target_type": "role",
            "target_id": role["id"],
            "relation": "contains",
        })

    # solution → skill (所有技能)
    for skill in skills:
        relationships.append({
            "source_type": "solution",
            "source_id": solution_id or solution_name,
            "target_type": "skill",
            "target_id": skill["id"],
            "relation": "contains",
        })

    return {
        "solution": {
            "id": solution_id,
            "name": solution_name,
            "description": solution_desc,
        },
        "roles": roles,
        # strip internal fields
        "skills": [{k: v for k, v in s.items() if k != "_raw_body"} for s in skills],
        "resources": resources,
        "relationships": relationships,
    }
