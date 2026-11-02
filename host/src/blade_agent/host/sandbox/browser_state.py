"""BSS browser identity; component addresses and credentials stay on the node."""

from dataclasses import dataclass


@dataclass(frozen=True)
class BrowserdEndpoint:
    container_id: str


class BrowserdDormant(Exception):
    """The user's persistent sandbox is stopped or has not been created."""
