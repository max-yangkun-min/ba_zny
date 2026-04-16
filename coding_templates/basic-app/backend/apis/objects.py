from typing import List
from fastapi import APIRouter, HTTPException
from models.objects import Object, ObjectService

router = APIRouter(prefix="/api/v1", tags=["objects"])
object_service = ObjectService()


@router.get("/objects", response_model=List[Object])
async def get_objects():
    """获取所有对象"""
    return object_service.get_all()


@router.get("/objects/{obj_id}", response_model=Object)
async def get_object(obj_id: int):
    """根据ID获取对象"""
    obj = object_service.get_by_id(obj_id)
    if not obj:
        raise HTTPException(status_code=404, detail="Object not found")
    return obj
