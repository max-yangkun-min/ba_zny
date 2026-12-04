"""Bank transfer settings kept in platform preferences."""

import logging

from pydantic import BaseModel, ConfigDict, ValidationError

from .auth import PLATFORM_USER_ID, UserDB

logger = logging.getLogger(__name__)
RECHARGE_CONFIG_KEY = "recharge.runtime_config"


class RechargeSettings(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)

    enabled: bool = False
    account_name: str = ""
    bank_name: str = ""
    bank_account: str = ""
    instructions: str = ""
    feishu_webhook_url: str = ""
    feishu_webhook_secret: str = ""

    @property
    def is_available(self) -> bool:
        return self.enabled and all((
            self.account_name, self.bank_name, self.bank_account, self.feishu_webhook_url,
        ))


class RechargeSettingsStore:
    def __init__(self, user_db: UserDB) -> None:
        self._user_db = user_db

    def load(self) -> RechargeSettings:
        raw = self._user_db.get_preference(PLATFORM_USER_ID, RECHARGE_CONFIG_KEY)
        if raw is not None:
            try:
                return RechargeSettings.model_validate_json(raw, strict=True)
            except ValidationError:
                logger.warning("Invalid bank transfer recharge settings")
        return RechargeSettings()

    def save(self, settings: RechargeSettings) -> None:
        self._user_db.set_preference(
            PLATFORM_USER_ID, RECHARGE_CONFIG_KEY, settings.model_dump_json(),
        )
