from fastapi import APIRouter, HTTPException

from schemas.demo import CreateDemoItemRequest, DemoItemResponse
from use_cases.demo_use_cases import DemoUseCases

router = APIRouter(prefix="/api/v1", tags=["demo"])
demo_use_cases = DemoUseCases()


@router.get("/demo/items", response_model=list[DemoItemResponse])
async def get_demo_items() -> list[DemoItemResponse]:
    """获取演示条目列表"""
    entities = demo_use_cases.list_demo_items()
    return [DemoItemResponse.model_validate(entity.__dict__) for entity in entities]


@router.get("/demo/items/{item_id}", response_model=DemoItemResponse)
async def get_demo_item(item_id: int) -> DemoItemResponse:
    """根据ID获取演示条目"""
    entity = demo_use_cases.get_demo_item(item_id)
    if not entity:
        raise HTTPException(status_code=404, detail="Demo item not found")
    return DemoItemResponse.model_validate(entity.__dict__)


@router.post("/demo/items", response_model=DemoItemResponse)
async def create_demo_item(payload: CreateDemoItemRequest) -> DemoItemResponse:
    """创建演示条目"""
    entity = demo_use_cases.create_demo_item(
        title=payload.title,
        content=payload.content,
        category=payload.category,
    )
    return DemoItemResponse.model_validate(entity.__dict__)
