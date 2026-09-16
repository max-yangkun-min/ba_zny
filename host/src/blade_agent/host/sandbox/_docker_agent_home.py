"""Prepare the immutable Blade agent home exposed to sandboxes."""

from __future__ import annotations

import hashlib
import logging
import re
import unicodedata

import docker.models.containers
from ._docker_threads import docker_to_thread

logger = logging.getLogger(__name__)

GLOBAL_AGENTS_DIR = "/root/.agents"
GLOBAL_SKILLS_DIR = "/root/.agents/skills"
GLOBAL_AGENTS_MD = "/root/.agents/AGENTS.md"
BAKED_AGENTS_MD_SOURCE = "/opt/blade/sandbox-meta/AGENTS.md"
BLADE_HOME_DIR = "/root/.blade"
SANDBOX_DESCRIPTION_PATH = "/root/.blade/SANDBOX_DESC.md"
# 烘焙说明的首行，从这份文档存在起就没变过。用它认出"这是平台写的拷贝"，
# 比逐字节对比当前镜像可靠：持久化 HOME 会跨镜像版本存活，而说明正文每次
# 升级都可能变，只对比当前版本会把旧版本的平台拷贝永远留在那里。
LEGACY_PLATFORM_COPY_BACKUP = "/root/.agents/AGENTS.md.platform-backup"
DEFAULT_GIT_USER_NAME = "Blade User"
GIT_EMAIL_DOMAIN = "users.noreply.blade.local"
GIT_IDENTITY_SETUP_COMMAND = (
    "(git config --global --includes --get user.name 2>/dev/null "
    "| grep -q '[^[:space:]]' || "
    'git config --global user.name "$1") && '
    "(git config --global --includes --get user.email 2>/dev/null "
    "| grep -q '[^[:space:]]' || "
    'git config --global user.email "$2")'
)


def normalize_git_user_name(user_name: str | None) -> str:
    """Return one safe Git author name while preserving Unicode display names."""
    safe_name = "".join(
        " " if char.isspace() else char
        for char in (user_name or "")
        if char.isspace() or unicodedata.category(char) not in {"Cc", "Cf", "Cs"}
    )
    normalized = " ".join(safe_name.split())
    if re.fullmatch(r"[^@\s]+@[^@\s]+", normalized):
        return DEFAULT_GIT_USER_NAME
    return normalized[:128] or DEFAULT_GIT_USER_NAME


def build_anonymous_git_email(user_id: str) -> str:
    """Derive one stable non-deliverable address without exposing the user ID."""
    digest = hashlib.sha256(
        f"blade-git-identity:{user_id}".encode("utf-8")
    ).hexdigest()[:12]
    return f"user-{digest}@{GIT_EMAIL_DOMAIN}"


async def install_agent_home(
    container: docker.models.containers.Container,
    *,
    user_id: str,
    user_name: str | None,
) -> None:
    """Install global agent files and missing Git identity in the mounted HOME.

    The baked sandbox description goes to its own path. ``/root/.agents/AGENTS.md``
    belongs to the user, so we never write it.

    One rule governs the leftover copy older builds put there: **move it aside
    only when it can be positively proven to be a byte-for-byte copy of the
    current manifest; otherwise leave it active, untouched.**

    That rule is deliberately narrow. A persisted HOME outlives image upgrades
    and the manifest text changes with them, so a copy baked by an older image
    is indistinguishable from one a user customized under the same heading.
    Guessing wrong in that direction silently stops the user's own rules from
    reaching the agent, which is a live functional regression; leaving an
    outdated manifest active is a bounded quality problem that disappears as
    volumes recycle, and the current description still reaches the agent
    through its own ``sandbox-description`` Context either way. Between those
    two, never deactivating user content wins.

    Moving instead of deleting costs nothing and keeps even a proven match
    recoverable, under a name instruction discovery does not pick up.

    The cleanup is one-off migration code. Once every persisted home volume has
    been recycled past this build, it can go.
    """
    git_user_name = normalize_git_user_name(user_name)
    git_user_email = build_anonymous_git_email(user_id)
    command = (
        f"mkdir -p {GLOBAL_AGENTS_DIR} {BLADE_HOME_DIR} && "
        f"cp {BAKED_AGENTS_MD_SOURCE} {SANDBOX_DESCRIPTION_PATH} && "
        f"{{ cmp -s {BAKED_AGENTS_MD_SOURCE} {GLOBAL_AGENTS_MD} "
        f"&& mv -f {GLOBAL_AGENTS_MD} {LEGACY_PLATFORM_COPY_BACKUP} || true; }} && "
        f"{GIT_IDENTITY_SETUP_COMMAND}"
    )
    try:
        result = await docker_to_thread(
            container.exec_run,
            ["sh", "-c", command, "blade-agent-home", git_user_name, git_user_email],
        )
    except Exception:
        logger.warning("初始化沙盒用户 Home 失败", exc_info=True)
        return
    if getattr(result, "exit_code", 0) not in (0, None):
        logger.warning("初始化沙盒用户 Home 返回非零: %s", result.output)
