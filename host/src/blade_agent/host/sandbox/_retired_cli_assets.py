"""Retire exact platform-installed assets without touching user CLI installs."""

from __future__ import annotations

import logging
import shlex
from typing import Any

logger = logging.getLogger(__name__)

# The Linux binary shipped by the former Feishu sandbox connector. Its bytes
# were verified against the host asset and the existing 226 sandbox. Unknown
# versions and user replacements are deliberately left alone.
_LARK_CLI_DIGESTS = ("4e4d338f98478a1fe0e974529c82c1df7682b003fd9591d33c2583bcaa158b97",)


def _cleanup_command(path: str, digests: tuple[str, ...]) -> str:
    target = shlex.quote(path)
    matches = "|".join(digests)
    return (
        f"f={target}; "
        'if [ -f "$f" ] && [ ! -L "$f" ]; then '
        'digest=$(sha256sum "$f" 2>/dev/null) || exit 0; '
        'digest=${digest%% *}; '
        f'case "$digest" in {matches}) rm -f -- "$f" ;; esac; '
        "fi; exit 0"
    )


def retired_cli_cleanup_command() -> str:
    return _cleanup_command("/usr/local/bin/lark-cli", _LARK_CLI_DIGESTS)


async def retire_docker_cli_assets(container: Any, to_thread: Any) -> None:
    try:
        await to_thread(
            container.exec_run,
            cmd=["sh", "-c", retired_cli_cleanup_command()],
            detach=False,
        )
    except Exception:
        logger.debug("旧平台 CLI 清理未完成，正常沙盒能力继续可用", exc_info=True)


async def retire_grpc_cli_assets(provider: Any, container_id: str) -> None:
    try:
        await provider._exec_on(
            container_id, retired_cli_cleanup_command(), cwd="/", timeout=10.0
        )
    except Exception:
        logger.debug("旧平台 CLI 清理未完成（gRPC），正常沙盒能力继续可用", exc_info=True)
