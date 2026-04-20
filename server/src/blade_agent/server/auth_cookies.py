from __future__ import annotations

from fastapi import Request
from fastapi.responses import Response

TOKEN_COOKIE_NAME = "blade_token"


def _should_use_secure_cookie(request: Request) -> bool:
    return request.url.scheme == "https"


def set_auth_cookie(request: Request, response: Response, token: str) -> None:
    response.set_cookie(
        TOKEN_COOKIE_NAME,
        token,
        httponly=True,
        secure=_should_use_secure_cookie(request),
        samesite="lax",
        path="/",
    )


def clear_auth_cookie(request: Request, response: Response) -> None:
    response.delete_cookie(
        TOKEN_COOKIE_NAME,
        path="/",
        secure=_should_use_secure_cookie(request),
        httponly=True,
        samesite="lax",
    )
