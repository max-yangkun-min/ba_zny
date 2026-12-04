"""Bank transfer instructions and submitted transfer notifications."""

import asyncio
import base64
import hashlib
import hmac
import time
from datetime import datetime
from decimal import Decimal
from typing import Annotated
from urllib.parse import quote
from zoneinfo import ZoneInfo

import httpx
from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field, StringConstraints, field_validator

from blade_agent.host.service_endpoints import PublicEndpointsError, public_service_url
from blade_agent.server import deps
from blade_agent.server.auth import AuthenticatedUser, UserDB, resolve_display_name
from blade_agent.server.recharge_config import RechargeSettings, RechargeSettingsStore

router = APIRouter(prefix="/api/recharge", tags=["recharge"])
COOLDOWN_SECONDS = 60
_pending_or_recent: set[str] = set()


def get_recharge_store(user_db: UserDB = Depends(deps.get_user_db)) -> RechargeSettingsStore:
    return RechargeSettingsStore(user_db)


def load_recharge_settings(
    store: RechargeSettingsStore = Depends(get_recharge_store),
) -> RechargeSettings:
    return store.load()


class RechargeConfig(BaseModel):
    available: bool
    account_name: str | None = None
    bank_name: str | None = None
    bank_account: str | None = None
    instructions: str | None = None


class TransferNotice(BaseModel):
    amount: Decimal = Field(ge=Decimal("0.01"), le=Decimal("10000000"), decimal_places=2)
    payer_name: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)]
    reference_code: str = Field(pattern=r"^BA充值 [0-9A-Za-z]{4} [A-HJKMNP-Z]{4}$")
    note: Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)] = ""

    @field_validator("amount")
    @classmethod
    def validate_amount_scale(cls, amount: Decimal) -> Decimal:
        exponent = amount.as_tuple().exponent
        if isinstance(exponent, int) and exponent < -2:
            raise ValueError("转账金额最多保留两位小数")
        return amount


@router.get("/config", response_model_exclude_none=True)
def recharge_config(
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
    settings: RechargeSettings = Depends(load_recharge_settings),
) -> RechargeConfig:
    if not settings.is_available:
        return RechargeConfig(available=False)
    return RechargeConfig(
        available=True,
        account_name=settings.account_name,
        bank_name=settings.bank_name,
        bank_account=settings.bank_account,
        instructions=settings.instructions,
    )


async def send_feishu(
    settings: RechargeSettings,
    title: str,
    lines: list[str],
    link: str | None = None,
) -> None:
    paragraphs = [[{"tag": "text", "text": line}] for line in lines]
    if link:
        paragraphs.append([{"tag": "a", "text": "打开用户额度页", "href": link}])
    payload = {
        "msg_type": "post",
        "content": {"post": {"zh_cn": {"title": title, "content": paragraphs}}},
    }
    if settings.feishu_webhook_secret:
        timestamp = str(int(time.time()))
        key = f"{timestamp}\n{settings.feishu_webhook_secret}".encode()
        payload["timestamp"] = timestamp
        payload["sign"] = base64.b64encode(hmac.new(key, digestmod=hashlib.sha256).digest()).decode()

    try:
        async with httpx.AsyncClient(timeout=10.0) as client:
            response = await client.post(settings.feishu_webhook_url, json=payload)
            response.raise_for_status()
            result = response.json()
            if isinstance(result, dict):
                code = result.get("code", result.get("StatusCode"))
                if type(code) is int and code == 0:
                    return
    except (httpx.HTTPError, httpx.InvalidURL, ValueError):
        pass
    raise HTTPException(502, "飞书通知发送失败，请检查机器人配置或稍后重试")


@router.post("/notify")
async def notify_recharge(
    payload: TransferNotice,
    auth: AuthenticatedUser = Depends(deps.get_current_auth),
    settings: RechargeSettings = Depends(load_recharge_settings),
) -> dict[str, str]:
    if not settings.is_available:
        raise HTTPException(400, "暂未开放对公转账充值")
    user_id = auth.user_id
    if payload.reference_code.split(" ")[1] != user_id.replace("-", "")[-4:].rjust(4, "0"):
        raise HTTPException(400, "对账附言与当前账号不匹配")
    if user_id in _pending_or_recent:
        raise HTTPException(429, "提交过于频繁，请稍后再试")

    _pending_or_recent.add(user_id)
    sent = False
    try:
        try:
            oauth_url = await asyncio.to_thread(public_service_url, "oauth")
        except PublicEndpointsError:
            oauth_url = None
        link = f"{oauth_url.rstrip('/')}/#/users/{quote(user_id, safe='')}?tab=quota" if oauth_url else None
        names = dict.fromkeys(filter(None, (resolve_display_name(auth, auth.claims), auth.username, user_id)))
        lines = [
            f"充值用户：{' / '.join(names)}",
            f"申报金额：¥{payload.amount:,.2f}",
            f"付款方户名：{payload.payer_name}",
            f"对账附言：{payload.reference_code}",
        ]
        if payload.note:
            lines.append(f"备注：{payload.note}")
        submitted_at = datetime.now(ZoneInfo("Asia/Shanghai"))
        lines.append(f"提交时间：{submitted_at:%Y-%m-%d %H:%M:%S}（北京时间）")
        await send_feishu(settings, "对公转账充值通知", lines, link)
        sent = True
    finally:
        if sent:
            asyncio.get_running_loop().call_later(COOLDOWN_SECONDS, _pending_or_recent.discard, user_id)
        else:
            _pending_or_recent.discard(user_id)
    return {"message": "已通知管理员。核对到账后，管理员将为你充值。"}
