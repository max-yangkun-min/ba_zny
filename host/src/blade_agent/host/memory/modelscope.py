"""Utilities for preparing the local memory embedding model."""

from __future__ import annotations

from pathlib import Path

from .service import MemoryServiceError

MODELSCOPE_EMBEDDING_GEMMA_ID = "google/embeddinggemma-300m"


def download_embedding_gemma_from_modelscope(
    *,
    cache_dir: str | Path,
    model_id: str = MODELSCOPE_EMBEDDING_GEMMA_ID,
) -> Path:
    """Download EmbeddingGemma from ModelScope and return the local directory."""
    try:
        from modelscope import snapshot_download
    except Exception as exc:  # pragma: no cover - import failure is environment-specific
        raise MemoryServiceError(
            "modelscope is required to download the local memory embedding model."
        ) from exc

    target = Path(cache_dir).expanduser()
    target.mkdir(parents=True, exist_ok=True)
    try:
        downloaded = snapshot_download(model_id, cache_dir=str(target))
    except Exception as exc:
        raise MemoryServiceError(
            f"Failed to download {model_id} from ModelScope: {exc}"
        ) from exc
    return Path(downloaded).expanduser().resolve()
