from models.demo import DemoItemEntity
from services.demo_service import DemoService


class DemoUseCases:
    """应用编排层：组织接口动作，不处理 HTTP 细节。"""

    def __init__(self, service: DemoService | None = None) -> None:
        self._service = service or DemoService()

    def list_demo_items(self) -> list[DemoItemEntity]:
        return self._service.list_demo_items()

    def get_demo_item(self, item_id: int) -> DemoItemEntity | None:
        return self._service.get_demo_item(item_id)

    def create_demo_item(self, title: str, content: str, category: str) -> DemoItemEntity:
        return self._service.create_demo_item(title, content, category)
