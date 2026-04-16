from fastapi import APIRouter

from .objects import router as objects_router

# 创建主路由
router = APIRouter()

# 注册各个模块的路由
router.include_router(objects_router, tags=["objects"])
