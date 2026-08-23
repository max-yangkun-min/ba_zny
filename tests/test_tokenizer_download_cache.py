from __future__ import annotations

from pathlib import Path

import pytest

from blade_agent.host.tokenize.client import TokenizerClient, TokenizerClientConfig


def _client(model_dir: str) -> TokenizerClient:
    client = object.__new__(TokenizerClient)
    client.model_dir = model_dir
    return client


def test_missing_bundled_tokenizer_downloads_to_writable_cache(
    tmp_path: Path, monkeypatch
) -> None:
    bundled_dir = tmp_path / "readonly-source" / "deepseek-v4"
    bundled_dir.mkdir(parents=True)
    cache_root = tmp_path / "cache"
    client = _client("deepseek-v4")
    client.config = TokenizerClientConfig(model="deepseek-v4", download_missing=True)
    monkeypatch.setattr(client, "_tokenizer_cache_root", lambda: cache_root)
    monkeypatch.setattr(client, "_candidate_tokenizer_urls", lambda: ["https://example/tokenizer"])

    def download(url: str, target: Path, *, expected_sha256: str | None = None) -> None:
        assert url == "https://example/tokenizer"
        assert expected_sha256 == client._EXPECTED_TOKENIZER_SHA256["deepseek-v4"]
        target.write_bytes(b"tokenizer")

    monkeypatch.setattr(client, "_download_tokenizer_json", download)

    path = client._ensure_tokenizer_json(bundled_dir)

    assert path == cache_root / "deepseek-v4" / "tokenizer.json"
    assert path.read_bytes() == b"tokenizer"
    assert not (bundled_dir / "tokenizer.json").exists()


def test_existing_bundled_tokenizer_still_wins_over_cache(
    tmp_path: Path, monkeypatch
) -> None:
    bundled_dir = tmp_path / "source" / "qwen3.5"
    bundled_dir.mkdir(parents=True)
    bundled_path = bundled_dir / "tokenizer.json"
    bundled_path.write_bytes(b"bundled")
    client = _client("qwen3.5")
    client.config = TokenizerClientConfig(model="qwen3.5")
    monkeypatch.setitem(client._EXPECTED_TOKENIZER_SHA256, "qwen3.5", None)
    monkeypatch.setattr(client, "_tokenizer_cache_root", lambda: tmp_path / "cache")

    path = client._ensure_tokenizer_json(bundled_dir)

    assert path == bundled_path


def test_default_read_is_local_only_and_does_not_create_cache(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    bundled_dir = tmp_path / "source" / "glm5"
    bundled_dir.mkdir(parents=True)
    cache_root = tmp_path / "cache"
    client = _client("glm5")
    client.config = TokenizerClientConfig(model="glm5")
    monkeypatch.setattr(client, "_tokenizer_cache_root", lambda: cache_root)
    monkeypatch.setattr(client, "_candidate_tokenizer_urls", lambda: ["https://should-not-run"])

    def fail_download(*args, **kwargs):
        raise AssertionError("ordinary tokenizer reads must not download")

    monkeypatch.setattr(client, "_download_tokenizer_json", fail_download)

    with pytest.raises(FileNotFoundError):
        client._ensure_tokenizer_json(bundled_dir)
    assert not cache_root.exists()
