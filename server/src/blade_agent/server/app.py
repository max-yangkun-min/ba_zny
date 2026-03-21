"""FastAPI + Socket.IO app factory."""

from __future__ import annotations

import os
from pathlib import Path

import socketio
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles

from .deps import init_deps
from .routes import auth, sessions, skills, swagger, tasks
from .socketio_handlers import register_handlers


def create_app(
    workspace: Path | None = None,
    skills_path: Path | None = None,
) -> FastAPI:
    """Create and configure the FastAPI + Socket.IO application."""
    if workspace is None:
        workspace = Path(os.environ.get("WORKSPACE_PATH", "workspace"))
    if skills_path is None:
        skills_path = Path(os.environ.get("SKILLS_PATH", "agent_env/skills"))

    # Initialize shared deps
    init_deps(workspace, skills_path)

    # Socket.IO server
    sio = socketio.AsyncServer(
        async_mode="asgi",
        cors_allowed_origins="*",
    )
    register_handlers(sio)

    static_dir = Path(__file__).resolve().parent / "static"

    # FastAPI app — disable default /docs (CDN); use routes/swagger + local /static
    app = FastAPI(title="Agent Server", docs_url=None, redoc_url=None)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["*"],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

    # REST routes
    app.include_router(auth.router)
    app.include_router(sessions.router)
    app.include_router(tasks.router)
    app.include_router(skills.router)
    app.include_router(swagger.router)

    app.mount("/static", StaticFiles(directory=str(static_dir)), name="static")

    # Mount Socket.IO as ASGI sub-app
    asgi_app = socketio.ASGIApp(sio, other_asgi_app=app)

    # Store sio on the FastAPI app for access if needed
    app.state.sio = sio

    return asgi_app  # type: ignore[return-value]
