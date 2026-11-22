"""Auth configuration reads. Call from worker threads, never the event loop."""

from __future__ import annotations

import copy
import logging
import threading
import time
from collections.abc import Callable
from typing import Any

import httpx

from blade_agent.host.questionnaire import Questionnaire
from blade_agent.host.service_endpoints import service_url

logger = logging.getLogger(__name__)


class CustomizationUnavailable(RuntimeError):
    """A required fresh configuration could not be confirmed."""


class CustomizationSource:
    def __init__(
        self,
        service_key: Callable[[], str],
        *,
        ttl: float = 30,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._service_key = service_key
        self._ttl = ttl
        self._clock = clock
        self._locks = {False: threading.Lock(), True: threading.Lock()}
        self._cache: dict[bool, tuple[float, dict[str, Any]]] = {}

    def values(self, *, runtime: bool = False, force: bool = False) -> dict[str, Any]:
        with self._locks[runtime]:
            now = self._clock()
            expires, previous = self._cache.get(runtime, (0, {}))
            if not force and now < expires:
                return copy.deepcopy(previous)
            ttl = self._ttl
            try:
                base = service_url("oauth").rstrip("/")
                headers = {}
                path = "/api/v1/config/public"
                if runtime:
                    key = self._service_key()
                    if not key:
                        raise ValueError("runtime configuration key is unavailable")
                    headers["Authorization"] = f"Bearer {key}"
                    path = "/api/v1/internal/config"
                with httpx.Client(timeout=2) as client:
                    response = client.get(
                        base + path, params={"service": "agent"}, headers=headers
                    )
                    response.raise_for_status()
                    values = response.json()["values"]
                    if not isinstance(values, dict):
                        raise ValueError("invalid configuration values")
                # Publish one validated manifest. Rejected data must never replace
                # the last successful snapshot used by ordinary display reads.
                raw_questionnaire = values.get("onboarding")
                if raw_questionnaire is not None:
                    values["onboarding"] = Questionnaire.model_validate(raw_questionnaire).model_dump()
                previous = values
            except Exception:
                ttl = 5.0
                logger.warning(
                    "Auth %s configuration unavailable; retaining last successful values",
                    "runtime" if runtime else "public",
                )
                if force:
                    raise CustomizationUnavailable() from None
            self._cache[runtime] = (self._clock() + ttl, previous)
            return copy.deepcopy(previous)

    def questionnaire(self, *, force: bool = False) -> Questionnaire | None:
        raw = self.values(force=force).get("onboarding")
        return Questionnaire.model_validate(raw) if raw is not None else None
