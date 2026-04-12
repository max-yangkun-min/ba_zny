"""Configuration helpers for document reader selection."""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from functools import lru_cache


logger = logging.getLogger(__name__)

_VALID_READERS = frozenset({"light", "docling"})


@dataclass(frozen=True, slots=True)
class DocumentReaderConfig:
    reader: str = "light"
    docling_path: str = ""
    docling_url: str = ""


@lru_cache(maxsize=1)
def get_document_reader_config() -> DocumentReaderConfig:
    reader = os.environ.get("DOCUMENT_READER", "light").strip().lower() or "light"
    if reader not in _VALID_READERS:
        reader = "light"

    config = DocumentReaderConfig(
        reader=reader,
        docling_path=os.environ.get("DOCLING_PATH", "").strip(),
        docling_url=os.environ.get("DOCLING_URL", "").strip(),
    )

    if config.reader == "docling" and not config.docling_url and not config.docling_path:
        logger.warning(
            "DOCUMENT_READER=docling 但未配置 DOCLING_URL 或 DOCLING_PATH，将回退到 light"
        )

    return config


def clear_document_reader_config_cache() -> None:
    get_document_reader_config.cache_clear()


def describe_document_reader_config(config: DocumentReaderConfig | None = None) -> str:
    resolved = config or get_document_reader_config()
    return (
        f"reader={resolved.reader} "
        f"docling_url={resolved.docling_url or '-'} "
        f"docling_path={resolved.docling_path or '-'}"
    )
