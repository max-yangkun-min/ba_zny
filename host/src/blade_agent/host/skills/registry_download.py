"""Remote skill download implementation."""

from __future__ import annotations

import io
import logging
import re
import shutil
from pathlib import Path
from typing import Any
from urllib.parse import quote
from zipfile import ZipFile

import httpx

from ..llm.config import get_ssl_verify
from .frontmatter import extract_skill_attrs_from_content
from .info import read_skill_id
from .registry_errors import SkillHubError
from .registry_url import registry_enabled

logger = logging.getLogger(__name__)


def download_skill_impl(
    registry: Any,
    skill_name: str,
    dest_dir: Path,
    *,
    skill_meta_type: Any,
    skill_id_parts: Any,
    canonical_to_disk: Any,
    extract_skill_zip: Any,
    directories_match: Any,
    registry_token: str | None = None,
    installed_only: bool = False,
) -> Any | None:
    from .use_service import SkillNotInstalledError

    if not registry_enabled(registry._registry_url):
        return None
    target_dir = Path(dest_dir).resolve()
    try:
        response = None
        resolved_skill_id = skill_name
        for candidate in (
            [skill_name] if "/" in skill_name else registry._id_candidates(skill_name)
        ):
            try:
                encoded_path = quote(candidate, safe="/")
                response = httpx.get(
                    f"{registry._registry_url}/api/skills/{encoded_path}/download",
                    params={"installed_only": "true"} if installed_only else None,
                    headers=(
                        {"Authorization": f"Bearer {registry_token}"}
                        if registry_token
                        else None
                    ),
                    timeout=30,
                    verify=get_ssl_verify(),
                )
                response.raise_for_status()
                resolved_skill_id = candidate
                break
            except httpx.HTTPStatusError as exc:
                if exc.response.status_code != 404:
                    raise SkillHubError.from_request(exc) from exc
                response = None
            except httpx.RequestError as exc:
                raise SkillHubError.from_request(exc) from exc
        if response is None:
            return None

        if response.headers.get("X-Skill-Installed") == "false":
            raise SkillNotInstalledError(skill_name)

        org, skill_basename = skill_id_parts(resolved_skill_id)
        resolved_skill_id = f"{org}/{skill_basename}"
        target_dir.mkdir(parents=True, exist_ok=True)
        safe_tmp_name = re.sub(r"[^A-Za-z0-9_.-]+", "_", f"{org}_{skill_basename}")
        extract_dir = target_dir / f".tmp_{safe_tmp_name}"
        if extract_dir.exists():
            shutil.rmtree(extract_dir)
        extract_dir.mkdir(parents=True, exist_ok=True)
        try:
            with ZipFile(io.BytesIO(response.content)) as zf:
                top_level_dirs = extract_skill_zip(zf, extract_dir)

            if "_common" in top_level_dirs:
                source_common = extract_dir / "_common"
                if not source_common.is_dir():
                    raise ValueError("下载包中的 _common 必须是目录")
                dest_common = target_dir / org / "_common"
                if dest_common.exists():
                    if not directories_match(source_common, dest_common):
                        raise ValueError(f"组织 {org!r} 的 _common 内容冲突")
                else:
                    dest_common.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(source_common), str(dest_common))

            source_skill_dir = extract_dir / skill_basename
            if skill_basename not in top_level_dirs or not source_skill_dir.is_dir():
                raise ValueError(f"技能下载包缺少目录 {skill_basename!r}")
            dest_skill_dir = target_dir / org / skill_basename
            if dest_skill_dir.exists():
                shutil.rmtree(dest_skill_dir)
            dest_skill_dir.parent.mkdir(parents=True, exist_ok=True)
            shutil.move(str(source_skill_dir), str(dest_skill_dir))
        finally:
            shutil.rmtree(extract_dir, ignore_errors=True)

        canonical_dir = target_dir / org / skill_basename
        final_md = next(
            (
                candidate
                for md_name in ("SKILL.md", "COMMAND.md")
                if (candidate := canonical_dir / md_name).exists()
            ),
            None,
        )
        if final_md is None:
            logger.warning("下载的技能 %r 缺少 SKILL.md 或 COMMAND.md", skill_name)
            raise SkillHubError(502, "Blade Hub 的技能下载包缺少技能说明文件")

        content = final_md.read_text(encoding="utf-8")
        parsed_name, description, sandbox_type, agent, stages, parallel_modes = (
            extract_skill_attrs_from_content(content, resolved_skill_id)
        )
        final_skill_id = read_skill_id(canonical_dir) or resolved_skill_id
        final_dir_name = canonical_to_disk(final_skill_id)
        return skill_meta_type(
            skill_id=final_skill_id,
            display_name=parsed_name if parsed_name and parsed_name != final_skill_id else "",
            dir_name=final_dir_name,
            description=description,
            md_path=str(final_md),
            local=False,
            sandbox_type=sandbox_type,
            agent=agent,
            _parsed_name=parsed_name or "",
            source_root=target_dir,
            source_dir=(target_dir / final_dir_name).resolve(),
            stages=stages,
            parallel_modes=parallel_modes,
        )
    except (SkillNotInstalledError, SkillHubError):
        raise
    except Exception as exc:
        logger.warning("下载技能 %r 失败：%s", skill_name, exc)
        raise SkillHubError(502, "无法解包或保存从 Blade Hub 下载的技能") from exc
