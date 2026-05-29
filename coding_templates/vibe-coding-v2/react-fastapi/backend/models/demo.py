from dataclasses import dataclass, field
from typing import Any


@dataclass(frozen=True)
class DemoItemEntity:
    """领域对象，不依赖 Web 框架或存储实现。"""

    id: int
    title: str
    summary: str = ""
    category: str = "general"
    details: dict[str, Any] = field(default_factory=dict)
