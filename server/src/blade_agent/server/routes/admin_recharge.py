"""Administrator settings for bank transfer recharge."""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, ConfigDict, HttpUrl, ValidationError

from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.recharge_config import RechargeSettings, RechargeSettingsStore

from .admin_env import _require_admin
from .recharge import get_recharge_store, load_recharge_settings, send_feishu

router = APIRouter(prefix="/api/admin/recharge", tags=["admin-recharge"])


class WebhookInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    feishu_webhook_url: str = ""
    feishu_webhook_secret: str = ""
    clear_feishu_webhook_secret: bool = False

    def resolve_webhook(self, saved: RechargeSettings) -> dict[str, str]:
        url = self.feishu_webhook_url if "feishu_webhook_url" in self.model_fields_set else saved.feishu_webhook_url
        if url:
            if not url.lower().startswith(("https://", "http://")):
                raise HTTPException(400, "请输入有效的飞书机器人地址（以 https:// 或 http:// 开头）")
            try:
                HttpUrl(url)
            except ValidationError:
                raise HTTPException(400, "请输入有效的飞书机器人地址（以 https:// 或 http:// 开头）") from None
        secret = "" if self.clear_feishu_webhook_secret else self.feishu_webhook_secret or saved.feishu_webhook_secret
        return {"feishu_webhook_url": url, "feishu_webhook_secret": secret}


class RechargeInput(WebhookInput):
    enabled: bool = False
    account_name: str = ""
    bank_name: str = ""
    bank_account: str = ""
    instructions: str = ""


class RechargeAdminConfig(BaseModel):
    enabled: bool
    available: bool
    account_name: str
    bank_name: str
    bank_account: str
    instructions: str
    feishu_webhook_url: str
    feishu_webhook_secret_configured: bool


def _admin_config(settings: RechargeSettings) -> RechargeAdminConfig:
    return RechargeAdminConfig(
        **settings.model_dump(exclude={"feishu_webhook_secret"}),
        available=settings.is_available,
        feishu_webhook_secret_configured=bool(settings.feishu_webhook_secret),
    )


@router.get("")
def read_recharge(
    auth: AuthenticatedUser = Depends(_require_admin),
    store: RechargeSettingsStore = Depends(get_recharge_store),
) -> RechargeAdminConfig:
    return _admin_config(store.load())


@router.put("")
def update_recharge(
    payload: RechargeInput,
    auth: AuthenticatedUser = Depends(_require_admin),
    store: RechargeSettingsStore = Depends(get_recharge_store),
) -> RechargeAdminConfig:
    settings = RechargeSettings(
        enabled=payload.enabled,
        account_name=payload.account_name,
        bank_name=payload.bank_name,
        bank_account=payload.bank_account,
        instructions=payload.instructions,
        **payload.resolve_webhook(store.load()),
    )
    store.save(settings)
    return _admin_config(settings)


@router.post("/test")
async def test_recharge_notification(
    payload: WebhookInput | None = None,
    auth: AuthenticatedUser = Depends(_require_admin),
    saved: RechargeSettings = Depends(load_recharge_settings),
) -> dict[str, str]:
    settings = RechargeSettings(**(payload or WebhookInput()).resolve_webhook(saved))
    if not settings.feishu_webhook_url:
        raise HTTPException(400, "请先填写飞书机器人地址")
    await send_feishu(settings, "对公转账充值测试", ["飞书群可以接收充值通知。"])
    return {"message": "测试通知已发送，请在飞书群查看"}
