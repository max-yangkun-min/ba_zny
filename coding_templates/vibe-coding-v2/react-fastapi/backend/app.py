from __future__ import annotations

import logging
import traceback
from datetime import datetime
from pathlib import Path

from apis import router as api_router
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.requests import Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

LOG_DIR = Path(__file__).resolve().parent / "logs"
LOG_DIR.mkdir(parents=True, exist_ok=True)
LOG_FILE = LOG_DIR / f"server-{datetime.now().strftime('%Y%m%d')}.log"

def setup_daily_file_logging() -> logging.FileHandler:
    file_handler = logging.FileHandler(LOG_FILE, encoding="utf-8")
    formatter = logging.Formatter("%(asctime)s [%(levelname)s] %(name)s - %(message)s")
    file_handler.setFormatter(formatter)
    file_handler.setLevel(logging.ERROR)

    for logger_name in ("backend", "uvicorn.error"):
        target_logger = logging.getLogger(logger_name)
        has_same_handler = any(
            isinstance(handler, logging.FileHandler)
            and getattr(handler, "baseFilename", "") == file_handler.baseFilename
            for handler in target_logger.handlers
        )
        if has_same_handler:
            continue
        target_logger.setLevel(logging.ERROR)
        target_logger.addHandler(file_handler)

    return file_handler


setup_daily_file_logging()
logger = logging.getLogger("backend.startup")

# 创建FastAPI应用
app = FastAPI(
    title="FastAPI Backend",
    version="0.1.0",
    description="FastAPI Backend API",
    openapi_url="/openapi.json",
)

# 设置CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# 包含API路由
app.include_router(api_router)


@app.on_event("startup")
async def on_startup() -> None:
    logger.info("service started")


@app.exception_handler(Exception)
async def unhandled_exception_handler(_request: Request, exc: Exception) -> JSONResponse:
    stack = "".join(traceback.format_exception(type(exc), exc, exc.__traceback__))
    logger.exception("unhandled exception")
    return JSONResponse(
        status_code=500,
        content={
            "error": "internal_server_error",
            "message": str(exc),
            "traceback": stack,
        },
    )


# 健康检查
@app.get("/health")
async def health_check():
    return {"status": "healthy", "message": "Service is running"}


_FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if _FRONTEND_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=_FRONTEND_DIST / "assets"), name="assets")

    @app.get("/{full_path:path}")
    async def serve_frontend(full_path: str):
        return FileResponse(_FRONTEND_DIST / "index.html")
else:
    @app.get("/")
    async def root():
        return {"message": "Welcome to FastAPI Backend"}


if __name__ == "__main__":
    import uvicorn

    logger.info("service startup requested on 0.0.0.0:5001")
    try:
        uvicorn.run(app, host="0.0.0.0", port=5001)
    except Exception:
        logger.exception("service startup failed")
        raise
