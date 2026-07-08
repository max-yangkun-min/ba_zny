"""License gate —— 挂在鉴权入口 authenticate_request 上，覆盖每个已认证请求。

挂在统一鉴权入口而非各业务路由：新增路由自动被覆盖。校验结果按 token 有效期
缓存，每个登录会话约只打一次 bo。
"""

from fastapi import HTTPException

from blade_agent.services.license_client import LicenseCheckFailed, get_license_client


async def enforce_license(token: str | None) -> None:
    """在已解析出身份后调用。invalid / unknown（bo 不可达）→ 403（fail-close）。

    仅已拿到过 valid 缓存的会话在宽限窗内放行，详见
    ``license_client.require_valid_license``（spec 260707-license-fail-close）。
    """
    try:
        await get_license_client().require_valid_license(token)
    except LicenseCheckFailed as exc:
        raise HTTPException(403, f"证书校验失败: {exc}") from exc
