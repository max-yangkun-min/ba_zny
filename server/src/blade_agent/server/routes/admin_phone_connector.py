"""管理员配置手机连接器的下载地址。

默认指向服务端自带的分发端点；部署方把自己的静态 APK 地址填进来之后，设置页的
二维码和下载链接就都指向那里。
"""

from __future__ import annotations

from fastapi import APIRouter, Depends

from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.phone_connector_config import (
    PhoneConnectorConfig,
    PhoneConnectorSettingsStore,
)

from .admin_env import _require_admin

router = APIRouter(prefix="/api/admin/phone-connector", tags=["admin-phone-connector"])


@router.get("")
def read_connector_config(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: PhoneConnectorSettingsStore = Depends(deps.get_phone_connector_store),
) -> PhoneConnectorConfig:
    del auth
    return store.load()


@router.put("")
def update_connector_config(
    payload: PhoneConnectorConfig,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: PhoneConnectorSettingsStore = Depends(deps.get_phone_connector_store),
) -> PhoneConnectorConfig:
    del auth
    return store.save(payload)
