from __future__ import annotations

import os

from blade_agent.server.oauth import oauth

_registered_providers: list[str] = []


def register_providers() -> list[str]:
    _registered_providers.clear()

    app_id = os.environ.get("FEISHU_APP_ID")
    app_secret = os.environ.get("FEISHU_APP_SECRET")
    if app_id and app_secret:
        if oauth.create_client("feishu") is None:
            oauth.register(
                name="feishu",
                client_id=app_id,
                client_secret=app_secret,
                authorize_url="https://passport.feishu.cn/suite/passport/oauth/authorize",
                access_token_url="https://passport.feishu.cn/suite/passport/oauth/token",
                userinfo_endpoint="https://passport.feishu.cn/suite/passport/oauth/userinfo",
                client_kwargs={
                    "token_endpoint_auth_method": "client_secret_post",
                },
            )
        _registered_providers.append("feishu")

    return list(_registered_providers)


def get_registered_providers() -> list[str]:
    return list(_registered_providers)
