"""Container-visible filesystem path constants."""

AGENT_WORKSPACE_DIR_NAME = "智能助手工作空间"
CONTAINER_AGENT_HOME = "/root"
WORKSPACE_PARENT_PATH = f"{CONTAINER_AGENT_HOME}/{AGENT_WORKSPACE_DIR_NAME}"


def container_group_workspace_path(group_id: str) -> str:
    if not group_id or group_id in {".", ".."} or "/" in group_id or "\\" in group_id:
        raise ValueError("Invalid chat group ID")
    return f"{CONTAINER_AGENT_HOME}/Groups/{group_id}"


def container_workspace_path(session_id: str) -> str:
    safe_session_id = (session_id or "session").strip().strip("/") or "session"
    return f"{WORKSPACE_PARENT_PATH}/{safe_session_id}"
