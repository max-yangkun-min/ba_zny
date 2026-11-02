"""Deployment read models consumed from Blade OS; BA does not manage app containers."""

from dataclasses import dataclass
from typing import Literal

DeployStatus = Literal["running", "restarting", "exited"]


@dataclass(frozen=True, slots=True)
class DeployRecord:
    session_id: str
    user_id: str
    name: str
    app_port: int
    host_port: int
    icon: str
    open_in: str
    created_at: float
    os_app_id: str
    status: DeployStatus
    container_id: str
    container_name: str
    is_redeploy: bool = False
    username: str = ""
