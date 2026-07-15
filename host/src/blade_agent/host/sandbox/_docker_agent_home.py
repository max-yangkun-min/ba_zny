"""建容器后铺设沙盒全局 agent home（``~/.agents``）。

``/root`` 被持久化 user-home 卷整体遮蔽，镜像烘焙的内容会被吃掉，所以全局
``~/.agents/{AGENTS.md, skills/}`` 必须在挂载就位后由 host 经 Docker API 铺进去：

- ``~/.agents/AGENTS.md``：从不被遮蔽的烘焙路径 ``/opt/blade/sandbox-meta/AGENTS.md``
  复制一份，满足社区约定（host 注入仍直接读烘焙路径，这份供沙盒内自查）。
- ``~/.agents/skills/<name>/``：把随后端发布的内置 skill 平铺进去（去掉 ``builtin/``
  中间层），作为默认条目，与运行时 ``npx skills add -g`` 装的同处一个目录。
"""

from __future__ import annotations

import asyncio
import io
import logging
import shutil
import shlex
import subprocess
import tarfile
import threading
from pathlib import Path

import docker.models.containers

from ..container_paths import CONTAINER_AGENT_HOME
from ..skills.builtin_source import iter_builtin_skill_dirs
from ._docker_stats import docker_operation_source

logger = logging.getLogger(__name__)

_to_thread = asyncio.to_thread

GLOBAL_AGENTS_DIR = "/root/.agents"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"
GLOBAL_AGENTS_MD = "/root/.agents/AGENTS.md"
BAKED_AGENTS_MD_SOURCE = "/opt/blade/sandbox-meta/AGENTS.md"
GENERATED_BLADE_CLI_SKILL = "blade-cli"
_blade_cli_skill_cache: dict[tuple[str, int, int], str] = {}
_blade_cli_skill_cache_lock = threading.Lock()
_builtin_skills_archive_cache: dict[tuple[str, ...], bytes] = {}
_builtin_skills_archive_lock = threading.Lock()


def _has_builtin_marker(content: str) -> bool:
    """兼容旧顶层标记和标准 Skill metadata 中的新标记。"""
    lines = content.splitlines()
    return any(line.startswith("blade_builtin:") for line in lines) or any(
        line.strip() == "blade_builtin: true" and line[:1].isspace()
        for line in lines
    )


def _generate_blade_cli_skill(blade_cli: Path) -> str:
    stat = blade_cli.stat()
    key = (str(blade_cli.resolve()), stat.st_mtime_ns, stat.st_size)
    with _blade_cli_skill_cache_lock:
        cached = _blade_cli_skill_cache.get(key)
        if cached is not None:
            return cached
        generated = subprocess.run(
            [str(blade_cli), "docs", "gen-skill"],
            check=True,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        ).stdout
        if generated.strip():
            _blade_cli_skill_cache.clear()
            _blade_cli_skill_cache[key] = generated
        return generated


def prepare_temp_agent_home(home_root: Path, blade_cli: Path | None) -> bool:
    """在临时容器的宿主 bind source 中预置 agent home。

    只管理带 ``blade_builtin`` 标记的内置目录；用户安装目录保持不动。
    返回 False 时调用方应回退到容器内完整铺设。
    """
    if blade_cli is None or not blade_cli.is_file():
        return False
    try:
        skills_root = home_root / ".agents" / "skills"
        skills_root.mkdir(parents=True, exist_ok=True)
        builtin_dirs = iter_builtin_skill_dirs()
        current_names = {item.name for item in builtin_dirs}
        current_names.add(GENERATED_BLADE_CLI_SKILL)

        for existing in skills_root.iterdir():
            if not existing.is_dir() or existing.name in current_names:
                continue
            skill_md = existing / "SKILL.md"
            try:
                is_builtin = _has_builtin_marker(skill_md.read_text(encoding="utf-8"))
            except OSError:
                is_builtin = False
            if is_builtin:
                shutil.rmtree(existing)

        for source in builtin_dirs:
            shutil.copytree(source, skills_root / source.name, dirs_exist_ok=True)

        generated = _generate_blade_cli_skill(blade_cli)
        if not generated.strip():
            return False
        target_dir = skills_root / GENERATED_BLADE_CLI_SKILL
        target_dir.mkdir(parents=True, exist_ok=True)
        temporary = target_dir / "SKILL.md.tmp"
        temporary.write_text(generated, encoding="utf-8")
        temporary.replace(target_dir / "SKILL.md")
        return True
    except Exception:
        logger.warning("宿主侧预置临时 agent home 失败，回退容器内铺设", exc_info=True)
        return False


async def install_agent_home(
    container: docker.models.containers.Container,
    *,
    content_prepared: bool = False,
) -> None:
    """铺设 ``~/.agents``：建目录、复制 AGENTS.md、平铺内置 skill。

    复用持久容器时也会刷新：本次不再发布的旧内置 skill 会被删除（防止发版移除/
    重命名后旧 skill 残留可见可调用），但**不动用户 ``npx -g`` 装的全局 skill**——
    靠 manifest ``~/.agents/.builtin-skills`` 区分哪些目录是内置托管的。

    失败只记录日志、不抛——全局 home 缺失不应阻断会话创建。
    """
    builtin_dirs = iter_builtin_skill_dirs()
    current_names = [d.name for d in builtin_dirs]
    if GENERATED_BLADE_CLI_SKILL not in current_names:
        current_names.append(GENERATED_BLADE_CLI_SKILL)

    # 1) 建父目录 + 复制 AGENTS.md（缺失只 warning，host 注入读烘焙路径本身）。
    setup = (
        f"mkdir -p {GLOBAL_SKILLS_DIR} && "
        f"(cp {BAKED_AGENTS_MD_SOURCE} {GLOBAL_AGENTS_MD} 2>/dev/null || "
        f'echo "agent-home: baked AGENTS.md missing" >&2)'
    )
    if not await _exec(container, setup, "mkdir/cp"):
        return

    if content_prepared:
        return

    # 2) reconcile：读上次的内置清单，删掉本次已不再发布的旧内置目录；
    #    用户装的不在清单里，永远不删。再写入本次清单。
    await _reconcile_builtin_skills(container, current_names)

    if builtin_dirs:
        # 3) 平铺内置 skill 到 ~/.agents/skills（tar 顶层 entry 为 <name>/...）。
        archive_data = _cached_builtin_skills_archive(builtin_dirs)
        try:
            with docker_operation_source("containers.put_archive", "install_agent_home"):
                await _to_thread(container.put_archive, GLOBAL_SKILLS_DIR, archive_data)
        except Exception:
            logger.warning("铺设内置 skill 到 ~/.agents/skills 失败", exc_info=True)
            return
        logger.info(
            "已铺设沙盒 agent home: %s（内置 skill %d 个）",
            GLOBAL_AGENTS_DIR, len(builtin_dirs),
        )

    # 4) blade-cli skill 由 CLI 二进制自身生成（cobra 命令定义是唯一真实源）。
    skill_path = f"{GLOBAL_SKILLS_DIR}/{GENERATED_BLADE_CLI_SKILL}/SKILL.md"
    tmp_path = f"{skill_path}.tmp"
    gen_cmd = (
        f"mkdir -p {GLOBAL_SKILLS_DIR}/{GENERATED_BLADE_CLI_SKILL} && "
        f"rm -f {tmp_path} && "
        f"blade docs gen-skill > {tmp_path} && "
        f"test -s {tmp_path} && "
        f"mv {tmp_path} {skill_path} || "
        f"{{ rm -f {tmp_path}; exit 1; }}"
    )
    await _exec(container, gen_cmd, "gen blade-cli skill")


def _cached_builtin_skills_archive(builtin_dirs: list[Path]) -> bytes:
    """同一 BA 进程内复用不可变内置 skill 包，避免逐用户重复扫描和打包。"""
    key = tuple(str(path.resolve()) for path in builtin_dirs)
    with _builtin_skills_archive_lock:
        cached = _builtin_skills_archive_cache.get(key)
        if cached is not None:
            return cached
        archive = io.BytesIO()
        with tarfile.open(fileobj=archive, mode="w") as tar:
            for skill_dir in builtin_dirs:
                tar.add(str(skill_dir), arcname=skill_dir.name)
        data = archive.getvalue()
        # 内置 skill 路径在进程生命周期内不变；保留单版本避免开发热更新时积累。
        _builtin_skills_archive_cache.clear()
        _builtin_skills_archive_cache[key] = data
        return data


async def _reconcile_builtin_skills(
    container: docker.models.containers.Container, current_names: list[str],
) -> None:
    """删除上次铺设、本次已不再发布的内置 skill。

    靠 SKILL.md frontmatter 的 ``blade_builtin: true`` 标记识别"内置托管"目录——
    标记内在于 skill 定义、随文件走，比外部 manifest 更健壮。用户 ``npx -g`` 装的
    没有该标记，因此**永远不会被删**。
    """
    try:
        listing = await _to_thread(
            container.exec_run,
            ["sh", "-c", f"ls -1 {GLOBAL_SKILLS_DIR} 2>/dev/null || true"],
            workdir=CONTAINER_AGENT_HOME,
        )
        existing = [n.strip() for n in _decode(listing.output).splitlines() if n.strip()]
        for name in existing:
            if name in current_names:
                continue  # 本次仍发布；put_archive 会覆盖重铺，保留
            md = f"{GLOBAL_SKILLS_DIR}/{name}/SKILL.md"
            flag = await _to_thread(
                container.exec_run,
                [
                    "sh",
                    "-c",
                    f"grep -Eq '^(blade_builtin:|[[:space:]]+blade_builtin: true)' {shlex.quote(md)}",
                ],
                workdir=CONTAINER_AGENT_HOME,
            )
            if getattr(flag, "exit_code", 1) == 0:
                # 内置托管、本次已下线 → 删除（不影响用户自装的全局 skill）
                await _to_thread(
                    container.exec_run,
                    ["sh", "-c", f"rm -rf {shlex.quote(f'{GLOBAL_SKILLS_DIR}/{name}')}"],
                    workdir=CONTAINER_AGENT_HOME,
                )
                logger.info("清理已下线的内置 skill: %s", name)
    except Exception:
        logger.warning("reconcile 内置 skill 失败", exc_info=True)


async def _exec(
    container: docker.models.containers.Container, script: str, label: str,
) -> bool:
    """在容器内执行 sh 脚本；返回是否成功（失败记录日志，不抛）。"""
    try:
        result = await _to_thread(
            container.exec_run,
            ["sh", "-c", script],
            workdir=CONTAINER_AGENT_HOME,
        )
    except Exception:
        logger.warning("铺设 ~/.agents 失败（%s 阶段）", label, exc_info=True)
        return False
    if getattr(result, "exit_code", 0) not in (0, None):
        logger.warning("铺设 ~/.agents %s 返回非零: %s", label, _decode(result.output))
        return False
    return True


def _decode(output: object) -> str:
    if isinstance(output, bytes):
        return output.decode("utf-8", errors="replace").strip()
    return str(output)
