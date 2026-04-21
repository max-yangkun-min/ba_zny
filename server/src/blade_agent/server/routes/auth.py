"""Auth routes: register, login, me."""

from __future__ import annotations

import os

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from blade_agent.server.auth import AuthenticatedUser, create_token
from blade_agent.server.auth_cookies import TOKEN_COOKIE_NAME, clear_auth_cookie, set_auth_cookie
from blade_agent.server.deps import get_current_auth, get_current_user_id, get_user_db

router = APIRouter(prefix="/api/auth", tags=["auth"])
_SESSION_USER_ID_KEY = "user_id"


class AuthRequest(BaseModel):
    username: str
    password: str


def _password_auth_disabled() -> bool:
    return os.environ.get("DISABLE_PASSWORD_AUTH", "").strip().lower() == "true"


def _request_auth_token(request: Request) -> str | None:
    auth = request.headers.get("Authorization", "")
    if auth.startswith("Bearer "):
        token = auth[7:].strip()
        return token or None
    token = request.cookies.get(TOKEN_COOKIE_NAME, "").strip()
    return token or None


@router.post("/register")
def register(body: AuthRequest, request: Request):
    if _password_auth_disabled():
        raise HTTPException(403, "Password registration is disabled")
    db = get_user_db()
    try:
        user = db.create(body.username, body.password)
    except ValueError as e:
        raise HTTPException(409, str(e))
    request.session[_SESSION_USER_ID_KEY] = user.id
    token = create_token(user)
    response = JSONResponse(
        {
            "token": token,
            "user": {
                "id": user.id,
                "username": user.username,
                "avatar_url": user.avatar_url,
            },
        }
    )
    set_auth_cookie(request, response, token)
    return response


@router.post("/login")
def login(body: AuthRequest, request: Request):
    if _password_auth_disabled():
        raise HTTPException(403, "Password login is disabled")
    db = get_user_db()
    user = db.verify(body.username, body.password)
    if not user:
        raise HTTPException(401, "Invalid credentials")
    request.session[_SESSION_USER_ID_KEY] = user.id
    token = create_token(user)
    response = JSONResponse(
        {
            "token": token,
            "user": {
                "id": user.id,
                "username": user.username,
                "avatar_url": user.avatar_url,
            },
        }
    )
    set_auth_cookie(request, response, token)
    return response


@router.get("/me")
def me(
    request: Request,
    auth_user: AuthenticatedUser = Depends(get_current_auth),
    user_id: str = Depends(get_current_user_id),
):
    db = get_user_db()
    user = db.get_by_id(user_id)
    if not user:
        raise HTTPException(404, "User not found")
    token = _request_auth_token(request)
    if token is None:
        raise HTTPException(401, "Missing auth token")
    return {
        "id": user.id,
        "username": user.username,
        "avatar_url": user.avatar_url,
        "token": token,
        "auth_type": auth_user.auth_type,
    }


@router.post("/logout")
def logout(request: Request):
    request.session.pop(_SESSION_USER_ID_KEY, None)
    response = JSONResponse({"ok": True})
    clear_auth_cookie(request, response)
    return response
