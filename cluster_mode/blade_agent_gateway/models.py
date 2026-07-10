from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class AuthenticatedIdentity:
    user_id: str
    token: str
    claims: dict[str, object]


@dataclass(frozen=True)
class Upstream:
    key: str
    http_base: str

    @property
    def ws_base(self) -> str:
        if self.http_base.startswith("https://"):
            return "wss://" + self.http_base.removeprefix("https://")
        if self.http_base.startswith("http://"):
            return "ws://" + self.http_base.removeprefix("http://")
        return self.http_base
