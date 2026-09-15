from __future__ import annotations

import json
import zipfile
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path

import pytest

from blade_agent.host import session_asset_store
from blade_agent.host.solutions import SolutionLoadError
from blade_agent.host.session_asset_store import (
    ASSET_TTL,
    AssetMetadata,
    SessionAssetArchiveError,
    SessionAssetExpiredError,
    SessionAssetNotFoundError,
    SessionAssetQuotaExceededError,
    SessionAssetStore,
    SessionAssetValidationError,
)


USER_ID = "user-123"

def _solution_yaml(solution_id: str = "demo_solution") -> str:
    return "\n".join(
        [
            f"id: {solution_id}",
            "name: Demo Solution",
            "manifest_version: 3",
            "version: 0.1.0",
            "layout_type: default",
            "roles:",
            "  - default",
            "",
        ]
    )


def _solution_zip(
    *,
    solution_yaml: str | None = None,
    files: dict[str, str | bytes] | None = None,
) -> bytes:
    buffer = BytesIO()
    with zipfile.ZipFile(buffer, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        if solution_yaml is not None:
            archive.writestr("solution.yaml", solution_yaml)
            archive.writestr(
                "roles/default/role.yaml",
                "id: default\nname: Default\nversion: 0.1.0\n",
            )
        for name, content in (files or {}).items():
            archive.writestr(name, content)
    return buffer.getvalue()


@pytest.fixture
def store(tmp_path: Path) -> SessionAssetStore:
    return SessionAssetStore(tmp_path / "session-assets" / "solutions")


@pytest.mark.asyncio
async def test_upload_load_and_read_metadata(store: SessionAssetStore) -> None:
    zip_bytes = _solution_zip(solution_yaml=_solution_yaml())

    metadata = await store.upload_solution(USER_ID, zip_bytes)

    assert metadata.user_id == USER_ID
    assert metadata.solution_id == "demo_solution"
    assert metadata.roles == ["default"]
    assert metadata.size_bytes == len(zip_bytes)
    assert metadata.file_count == 2

    saved = store.get_metadata(USER_ID, metadata.asset_id)
    assert saved == metadata

    solution = store.load_solution(USER_ID, metadata.asset_id)
    assert solution.id == "demo_solution"
    assert solution.source_dir == store._base_dir / USER_ID / metadata.asset_id / "unpacked"


@pytest.mark.asyncio
async def test_upload_text_files_loads_solution(store: SessionAssetStore) -> None:
    files = [
        ("solution.yaml", _solution_yaml()),
        ("roles/default/role.yaml", "id: default\nname: Default\nversion: 0.1.0\n"),
        ("roles/default/AGENTS.md.j2", "You are a useful assistant."),
    ]

    metadata = await store.upload_solution_files(USER_ID, files)

    assert metadata.solution_id == "demo_solution"
    assert metadata.file_count == 3
    assert metadata.size_bytes == sum(len(content.encode("utf-8")) for _, content in files)
    assert store.load_solution(USER_ID, metadata.asset_id).id == "demo_solution"


@pytest.mark.asyncio
async def test_uploaded_solution_rejects_invisible_prefill_skill(
    store: SessionAssetStore,
) -> None:
    metadata = await store.upload_solution_files(
        USER_ID,
        [
            ("solution.yaml", _solution_yaml()),
            (
                "roles/default/role.yaml",
                "\n".join(
                    [
                        "id: default",
                        "name: Default",
                        "version: 0.1.0",
                        "local_skills: []",
                        "imported_skills: []",
                        "prefill_skills:",
                        "  - hidden",
                    ]
                ),
            ),
        ],
    )

    with pytest.raises(SolutionLoadError, match="not visible to the role"):
        store.load_solution(USER_ID, metadata.asset_id)


@pytest.mark.asyncio
async def test_delete_asset_releases_user_quota(store: SessionAssetStore) -> None:
    metadata = await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml()))

    assert await store.delete_asset(USER_ID, metadata.asset_id) is True
    assert await store.delete_asset(USER_ID, metadata.asset_id) is False
    assert store.count_user_assets(USER_ID) == 0


@pytest.mark.parametrize("unsafe_name", ["../evil.txt", "/tmp/evil.txt", r"nested\evil.txt"])
@pytest.mark.asyncio
async def test_upload_text_files_rejects_unsafe_paths(
    store: SessionAssetStore,
    unsafe_name: str,
) -> None:
    with pytest.raises(SessionAssetArchiveError, match="unsafe path"):
        await store.upload_solution_files(
            USER_ID,
            [("solution.yaml", _solution_yaml()), (unsafe_name, "bad")],
        )


@pytest.mark.asyncio
async def test_upload_text_files_rejects_duplicate_paths(store: SessionAssetStore) -> None:
    with pytest.raises(SessionAssetArchiveError, match="duplicate file path"):
        await store.upload_solution_files(
            USER_ID,
            [("solution.yaml", _solution_yaml()), ("solution.yaml", "duplicate")],
        )


@pytest.mark.parametrize(
    "unsafe_name",
    [
        "../evil.txt",
        "/tmp/evil.txt",
        r"nested\evil.txt",
    ],
)
@pytest.mark.asyncio
async def test_upload_rejects_path_traversal_entries(
    store: SessionAssetStore,
    unsafe_name: str,
) -> None:
    zip_bytes = _solution_zip(
        solution_yaml=_solution_yaml(),
        files={unsafe_name: "bad"},
    )

    with pytest.raises(SessionAssetArchiveError, match="unsafe path"):
        await store.upload_solution(USER_ID, zip_bytes)


@pytest.mark.asyncio
async def test_upload_rejects_zip_bomb_when_unpacked_size_exceeds_limit(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_asset_store, "MAX_UNPACKED_SIZE_BYTES", 20)
    zip_bytes = _solution_zip(solution_yaml=_solution_yaml())

    with pytest.raises(SessionAssetArchiveError, match="expands beyond"):
        await store.upload_solution(USER_ID, zip_bytes)


@pytest.mark.asyncio
async def test_upload_rejects_too_many_files(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_asset_store, "MAX_FILE_COUNT", 1)
    zip_bytes = _solution_zip(
        solution_yaml=_solution_yaml(),
        files={"extra.txt": "more"},
    )

    with pytest.raises(SessionAssetArchiveError, match="exceeds 1 files"):
        await store.upload_solution(USER_ID, zip_bytes)


@pytest.mark.asyncio
async def test_upload_rejects_when_user_quota_is_full(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_asset_store, "MAX_ASSETS_PER_USER", 1)
    await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml("first")))

    with pytest.raises(SessionAssetQuotaExceededError, match="quota"):
        await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml("second")))


@pytest.mark.asyncio
async def test_load_rejects_expired_asset(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(session_asset_store, "ASSET_TTL", timedelta(seconds=-1))
    metadata = await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml()))

    assert store.get_metadata(USER_ID, metadata.asset_id) is None
    with pytest.raises(SessionAssetExpiredError, match="expired"):
        store.load_solution(USER_ID, metadata.asset_id)


@pytest.mark.asyncio
async def test_cleanup_expired_deletes_asset_directory(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    metadata = await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml()))
    asset_dir = store._base_dir / USER_ID / metadata.asset_id
    expired = AssetMetadata(
        asset_id=metadata.asset_id,
        user_id=metadata.user_id,
        solution_id=metadata.solution_id,
        roles=metadata.roles,
        created_at=(datetime.now(UTC) - ASSET_TTL - timedelta(minutes=1)).isoformat(),
        expires_at=(datetime.now(UTC) - timedelta(seconds=1)).isoformat(),
        size_bytes=metadata.size_bytes,
        unpacked_size_bytes=metadata.unpacked_size_bytes,
        file_count=metadata.file_count,
    )
    (asset_dir / "metadata.json").write_text(
        json.dumps(asdict(expired)),
        encoding="utf-8",
    )

    removed = await store.cleanup_expired()

    assert removed == 1
    assert not asset_dir.exists()


@pytest.mark.asyncio
async def test_upload_rejects_zip_without_solution_yaml(store: SessionAssetStore) -> None:
    zip_bytes = _solution_zip(solution_yaml=None, files={"README.md": "missing manifest"})

    with pytest.raises(SessionAssetValidationError, match="solution.yaml"):
        await store.upload_solution(USER_ID, zip_bytes)


@pytest.mark.asyncio
async def test_upload_failure_removes_temporary_directory(
    store: SessionAssetStore,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(SessionAssetStore, "_new_asset_id", lambda self, user_id: "fixed-asset")

    def fail_manifest(self: SessionAssetStore, solution_dir: Path) -> None:
        assert (solution_dir / "solution.yaml").is_file()
        raise SessionAssetValidationError("manifest failed after extraction")

    monkeypatch.setattr(SessionAssetStore, "_load_manifest_for_upload", fail_manifest)

    with pytest.raises(SessionAssetValidationError, match="manifest failed"):
        await store.upload_solution(USER_ID, _solution_zip(solution_yaml=_solution_yaml()))

    assert not (store._base_dir / USER_ID / "fixed-asset.tmp").exists()
    assert not (store._base_dir / USER_ID / "fixed-asset").exists()


def test_get_metadata_returns_none_for_unsafe_asset_id(store: SessionAssetStore) -> None:
    assert store.get_metadata(USER_ID, "../asset") is None


def test_load_rejects_missing_asset(store: SessionAssetStore) -> None:
    with pytest.raises(SessionAssetNotFoundError):
        store.load_solution(USER_ID, "missing")
