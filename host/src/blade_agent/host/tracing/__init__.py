"""Tracing provider factory for host-layer observability backends."""

from __future__ import annotations

import logging
import os

from blade_agent.core.protocols.tracing import CompositeTracingProvider, TracingProvider

from .helicone import HeliconeTracingProvider
from .langfuse import LangfuseTracingProvider

logger = logging.getLogger(__name__)


def _parse_enabled_backends() -> set[str] | None:
    raw = os.environ.get("TRACING_BACKENDS")
    if raw is None:
        return None
    enabled = {item.strip().lower() for item in raw.split(",") if item.strip()}
    unknown = enabled - {"helicone", "langfuse"}
    if unknown:
        logger.warning("Ignoring unknown tracing backends: %s", ", ".join(sorted(unknown)))
    return enabled & {"helicone", "langfuse"}


def create_tracing_provider() -> TracingProvider | None:
    """Create tracing providers from environment variables."""

    providers: list[TracingProvider] = []
    enabled_backends = _parse_enabled_backends()

    helicone_api_key = os.environ.get("HELICONE_API_KEY", "").strip()
    if helicone_api_key and (enabled_backends is None or "helicone" in enabled_backends):
        try:
            providers.append(HeliconeTracingProvider(helicone_api_key))
        except Exception:
            logger.warning("Failed to initialize Helicone tracing provider", exc_info=True)

    langfuse_public_key = os.environ.get("LANGFUSE_PUBLIC_KEY", "").strip()
    langfuse_secret_key = os.environ.get("LANGFUSE_SECRET_KEY", "").strip()
    if (
        langfuse_public_key
        and langfuse_secret_key
        and (enabled_backends is None or "langfuse" in enabled_backends)
    ):
        try:
            host = os.environ.get("LANGFUSE_HOST", "").strip() or None
            providers.append(
                LangfuseTracingProvider(
                    langfuse_public_key,
                    langfuse_secret_key,
                    host,
                )
            )
        except Exception:
            logger.warning("Failed to initialize Langfuse tracing provider", exc_info=True)

    if not providers:
        return None
    if len(providers) == 1:
        return providers[0]
    return CompositeTracingProvider(providers)
