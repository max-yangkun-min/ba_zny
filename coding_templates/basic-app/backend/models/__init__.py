from fastapi import APIRouter

# 导出对象模型和服务
from .objects import Object, ObjectService

__all__ = ["Object", "ObjectService"]

# 创建主路由
router = APIRouter()
