"""License gate —— 挂在鉴权入口 authenticate_request 上，覆盖每个已认证请求。

历史教训：曾把校验只挂在 session 创建路由（76c92acc），建完 session 后的续聊
不再校验，且整块被一次提交删除（4d579d01）。现改挂在统一鉴权入口，删它=删鉴权，
且新增路由自动被覆盖。校验结果按 token 有效期缓存，每个登录会话约只打一次 bo。
"""

from fastapi import HTTPException

from blade_agent.services.license_client import LicenseCheckFailed, get_license_client


def enforce_license(token: str | None) -> None:
    """在已解析出身份后调用。invalid → 403；unknown（bo 不可达）→ 放行。"""
    try:
        get_license_client().require_valid_license(token)
    except LicenseCheckFailed as exc:
        raise HTTPException(403, f"证书校验失败: {exc}") from exc
