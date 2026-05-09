from typing import Any

from pydantic import BaseModel, Field


class DemoItemResponse(BaseModel):
    id: int
    title: str
    summary: str = ""
    category: str = "general"
    details: dict[str, Any] = Field(default_factory=dict)


class CreateDemoItemRequest(BaseModel):
    title: str
    content: str
    category: str = "general"
