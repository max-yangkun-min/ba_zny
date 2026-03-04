"""Auth routes: register, login, me."""

from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel

from blade_agent.server.auth import create_token
from blade_agent.server.deps import get_current_user_id, get_user_db

router = APIRouter(prefix="/api/auth", tags=["auth"])


class AuthRequest(BaseModel):
    username: str
    password: str


@router.post("/register")
def register(body: AuthRequest):
    db = get_user_db()
    try:
        user = db.create(body.username, body.password)
    except ValueError as e:
        raise HTTPException(409, str(e))
    return {"token": create_token(user), "user": {"id": user.id, "username": user.username}}


@router.post("/login")
def login(body: AuthRequest):
    db = get_user_db()
    user = db.verify(body.username, body.password)
    if not user:
        raise HTTPException(401, "Invalid credentials")
    return {"token": create_token(user), "user": {"id": user.id, "username": user.username}}


@router.get("/me")
def me(user_id: str = Depends(get_current_user_id)):
    db = get_user_db()
    user = db.get_by_id(user_id)
    if not user:
        raise HTTPException(404, "User not found")
    return {"id": user.id, "username": user.username}
