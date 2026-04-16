from typing import List, Dict, Any
from pydantic import BaseModel


class Object(BaseModel):
    """通用对象模型"""

    id: int
    name: str
    description: str = ""
    type: str = "default"
    metadata: Dict[str, Any] = {}


class ObjectService:
    """简化的对象服务类，只提供get功能"""

    def __init__(self):
        # 初始化一些示例数据
        self.objects = [
            Object(
                id=1,
                name="示例对象1",
                description="这是一个示例对象",
                type="example",
                metadata={"key": "value"},
            ),
            Object(
                id=2,
                name="示例对象2",
                description="另一个示例对象",
                type="example",
                metadata={"category": "test"},
            ),
        ]

    def get_all(self) -> List[Object]:
        """获取所有对象"""
        return self.objects

    def get_by_id(self, obj_id: int) -> Object:
        """根据ID获取对象"""
        for obj in self.objects:
            if obj.id == obj_id:
                return obj
        return None
