"""Auth routes: register, login, me."""

from __future__ import annotations

import os

from fastapi import APIRouter, Depends, HTTPException, Request
from pydantic import BaseModel

from blade_agent.server.auth import create_token
from blade_agent.server.deps import get_current_user_id, get_user_db

router = APIRouter(prefix="/api/auth", tags=["auth"])
_SESSION_USER_ID_KEY = "user_id"


class AuthRequest(BaseModel):
    username: str
    password: str


def _password_auth_disabled() -> bool:
    return os.environ.get("DISABLE_PASSWORD_AUTH", "").lower() == "true"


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
    return {
        "token": create_token(user),
        "user": {
            "id": user.id,
            "username": user.username,
            "avatar_url": user.avatar_url,
        },
    }


@router.post("/login")
def login(body: AuthRequest, request: Request):
    if _password_auth_disabled():
        raise HTTPException(403, "Password login is disabled")
    db = get_user_db()
    user = db.verify(body.username, body.password)
    if not user:
        raise HTTPException(401, "Invalid credentials")
    request.session[_SESSION_USER_ID_KEY] = user.id
    return {
        "token": create_token(user),
        "user": {
            "id": user.id,
            "username": user.username,
            "avatar_url": user.avatar_url,
        },
    }


@router.get("/me")
def me(user_id: str = Depends(get_current_user_id)):
    db = get_user_db()
    user = db.get_by_id(user_id)
    if not user:
        raise HTTPException(404, "User not found")
    return {"id": user.id, "username": user.username, "avatar_url": user.avatar_url}


@router.post("/logout")
def logout(request: Request):
    request.session.pop(_SESSION_USER_ID_KEY, None)
    return {"ok": True}
