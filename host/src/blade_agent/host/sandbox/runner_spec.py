"""Cold sandbox inputs for the Go execution owner; this never calls Docker."""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from ._docker_helpers import detect_dri_render_node, normalize_port_bindings
from .container_spec import build_sandbox_container_spec, runner_daemon_publish_host
from .docker_bg import BG_WRAPPER_CONTAINER_PATH, SUPERVISOR_CONTAINER_PATH
from ._docker_agent_home import GLOBAL_SKILLS_DIR, build_anonymous_git_email, normalize_git_user_name


def runner_sandbox_spec(provider: Any) -> dict[str, Any]:
    from ..skills import legacy_mcp_adapter
    from ..db import get_host_id

    if provider._port_bindings_resolver is not None:
        provider._port_bindings = normalize_port_bindings(provider._port_bindings_resolver())

    spec = build_sandbox_container_spec(provider._config, workspace_path="/root/智能助手工作空间")
    mounts = [
        {"source": str(provider._prepare_wrapper_script()), "target": SUPERVISOR_CONTAINER_PATH, "readonly": True},
        {"source": str(provider._prepare_bg_wrapper_script()), "target": BG_WRAPPER_CONTAINER_PATH, "readonly": True},
        {"source": str(provider._builtin_skills_source_root), "target": GLOBAL_SKILLS_DIR, "readonly": True},
    ]
    home = provider._user_home_host_path
    if home is not None:
        mounts.append({"source": str(home), "target": "/root"})
    else:
        from ._docker_persistent import _build_user_home_volume_name
        (provider._root / ".root").mkdir(parents=True, exist_ok=True)
        provider._daemon_run_root.mkdir(parents=True, exist_ok=True)
        mounts.extend([
            {"source": _build_user_home_volume_name(provider._user_id) if provider._is_persistent else str(provider._root / ".root"),
             "target": "/root", "volume": provider._is_persistent},
            {"source": str(provider._root.parent), "target": str(Path(provider.CONTAINER_SESSION_DIR).parent)},
            {"source": str(provider._daemon_run_root), "target": "/var/blade/daemon"},
        ])
    if provider._needs_background_bind_mount():
        mounts.append({"source": str(provider._bg_logs_root), "target": "/var/blade/bg"})
    mounts.extend({"source": source, "target": target, "readonly": True, "extra": True}
                  for source, target in provider._extra_app_mounts)
    memory, shares, storage = provider._resource_limits()
    config = provider._config
    io_limits = config.io_limits_provider() if config.io_limits_provider else config.io_limits
    blade = provider._resolve_blade_cli_binary()
    return {
        "host_id": get_host_id(), "name": provider._build_container_name("default"), "image": provider._image,
        "user": spec.user or "", "environment": spec.environment, "mounts": mounts,
        "memory": memory, "cpu_shares": shares, "storage": storage,
        "cpu_ratio": config.cpu_limit_ratio, "cpu_max": config.cpu_limit_max_cores,
        "render_node": detect_dri_render_node(),
        "pids": config.pids_limit, "seccomp": config.browser_seccomp,
        "io_limits": io_limits.model_dump() if io_limits is not None else None,
        "persistent": provider._is_persistent,
        "ports": [{"host_port": h, "container_port": c} for h, c in provider._port_bindings],
        "publish_host": runner_daemon_publish_host(),
        "appmirror_publish_host": os.environ.get("BLADE_APPMIRRORD_PUBLISH_HOST", "127.0.0.1"),
        "proxy_host": os.environ.get("BLADE_BROWSERD_PROXY_HOST", ""),
        "daemon_root": provider._container_daemon_run_root,
        "git_name": normalize_git_user_name(provider._git_user_name),
        "git_email": build_anonymous_git_email(provider._user_id),
        "assets": [
            {"source": str(blade) if blade else "", "target": "bin/blade", "mode": 0o755},
            {"source": str(provider._resolve_builtin_cli_asset("langchain2cli.py")), "target": "bin/langchain2cli", "mode": 0o555},
            {"source": str(Path(legacy_mcp_adapter.__file__)), "target": "lib/blade/legacy_skill_mcp.py", "mode": 0o555},
        ],
    }
