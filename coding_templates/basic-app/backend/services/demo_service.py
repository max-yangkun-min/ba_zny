from models.demo import DemoItemEntity
from repositories.demo_repository import DemoRepository


class DemoService:
    """业务服务：通过仓储层访问 sqlite。"""

    def __init__(self, repository: DemoRepository | None = None) -> None:
        self._repository = repository or DemoRepository()

    def list_demo_items(self) -> list[DemoItemEntity]:
        return self._repository.list_items()

    def get_demo_item(self, item_id: int) -> DemoItemEntity | None:
        return self._repository.get_item(item_id)

    def create_demo_item(self, title: str, content: str, category: str) -> DemoItemEntity:
        if content == "错误数据":
            raise RuntimeError("demo content cannot be 错误数据")

        entity = DemoItemEntity(
            id=0,
            title=title,
            summary=content,
            category=category,
            details={},
        )
        return self._repository.create_item(entity)
