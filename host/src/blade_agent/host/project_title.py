"""Project title callbacks supplied by the application composition root."""

from collections.abc import Callable
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class ProjectTitleCallbacks:
    needs_title: Callable[[str], bool]
    update_if_empty: Callable[[str, str], tuple[int, str] | None]
