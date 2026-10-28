"""Session-scoped uploaded solution asset storage."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import stat
import uuid
import zipfile
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import UTC, datetime, timedelta
from io import BytesIO
from pathlib import Path, PurePosixPath, PureWindowsPath
from tempfile import TemporaryDirectory
from typing import Any

from blade_agent.host.solutions.manifest import SolutionLoadError, load_manifest
from blade_agent.host.solutions.model import Solution
from blade_agent.host.solutions.prompt_renderer import compile_template
from blade_agent.host.solutions.registry import (
    _load_roles,
    _validate_local_skill_refs,
    validate_prefill_skills,
    _validate_skill_collisions,
)

logger = logging.getLogger(__name__)

MAX_ZIP_SIZE_BYTES = 100 * 1024 * 1024
MAX_UNPACKED_SIZE_BYTES = 500 * 1024 * 1024
MAX_FILE_COUNT = 10_000
MAX_ASSETS_PER_USER = 50
ASSET_TTL = timedelta(hours=24)
COPY_CHUNK_SIZE = 1024 * 1024


class SessionAssetError(RuntimeError):
    """Base class for session asset storage errors."""

    status_code = 400


class SessionAssetTooLargeError(SessionAssetError):
    """Raised when an uploaded zip exceeds the hard size limit."""

    status_code = 413


class SessionAssetQuotaExceededError(SessionAssetError):
    """Raised when a user has too many stored assets."""

    status_code = 429


class SessionAssetArchiveError(SessionAssetError):
    """Raised when an uploaded zip is unsafe or malformed."""

    status_code = 400


class SessionAssetValidationError(SessionAssetError):
    """Raised when the extracted asset is not a valid solution bundle."""

    status_code = 422


class SessionAssetNotFoundError(SessionAssetError):
    """Raised when an asset does not exist or belongs to another user."""

    status_code = 404


class SessionAssetExpiredError(SessionAssetError):
    """Raised when an asset exists but its TTL has elapsed."""

    status_code = 404


@dataclass(frozen=True, slots=True)
class AssetMetadata:
    asset_id: str
    user_id: str
    solution_id: str
    roles: list[str]
    created_at: str
    expires_at: str
    size_bytes: int
    unpacked_size_bytes: int
    file_count: int


class SessionAssetStore:
    def __init__(self, base_dir: Path) -> None:
        self._base_dir = base_dir
        self._base_dir.mkdir(parents=True, exist_ok=True)

    @contextmanager
    def prepare_solution_files(
        self, user_id: str, files: list[tuple[str, str]]
    ) -> Iterator[Solution]:
        """Stage one install without a client-owned upload or persistent quota."""
        with TemporaryDirectory(prefix="blade-solution-") as directory:
            store = SessionAssetStore(Path(directory))
            metadata = store._upload_solution_files_sync(user_id, files)
            yield store.load_solution(user_id, metadata.asset_id)

    async def upload_solution(self, user_id: str, zip_bytes: bytes) -> AssetMetadata:
        """Validate and store a solution zip as a temporary session asset."""
        return await asyncio.to_thread(self._upload_solution_sync, user_id, zip_bytes)

    async def upload_solution_files(
        self,
        user_id: str,
        files: list[tuple[str, str]],
    ) -> AssetMetadata:
        """Validate and store declarative UTF-8 solution files."""
        return await asyncio.to_thread(
            self._upload_solution_files_sync,
            user_id,
            files,
        )

    def load_solution(self, user_id: str, asset_id: str) -> Solution:
        """Load a non-expired uploaded solution without registering it globally."""
        asset_dir = self._asset_dir(user_id, asset_id)
        metadata = self._read_metadata(asset_dir)
        if metadata is None or metadata.user_id != user_id:
            raise SessionAssetNotFoundError(f"session asset {asset_id!r} not found")
        if self._is_expired(metadata):
            raise SessionAssetExpiredError(f"session asset {asset_id!r} has expired")

        solution_dir = asset_dir / "unpacked"
        if not solution_dir.is_dir():
            raise SessionAssetNotFoundError(f"session asset {asset_id!r} not found")
        return self._load_solution(solution_dir)

    def get_metadata(self, user_id: str, asset_id: str) -> AssetMetadata | None:
        """Return metadata for a non-expired asset owned by the user."""
        try:
            asset_dir = self._asset_dir(user_id, asset_id)
        except SessionAssetNotFoundError:
            return None
        metadata = self._read_metadata(asset_dir)
        if metadata is None or metadata.user_id != user_id or self._is_expired(metadata):
            return None
        return metadata

    def count_user_assets(self, user_id: str) -> int:
        """Count stored assets for a user."""
        try:
            user_dir = self._user_dir(user_id)
        except SessionAssetNotFoundError:
            return 0
        if not user_dir.is_dir():
            return 0
        count = 0
        for asset_dir in user_dir.iterdir():
            if not asset_dir.is_dir() or asset_dir.name.endswith(".tmp"):
                continue
            metadata = self._read_metadata(asset_dir)
            if metadata is not None and metadata.user_id == user_id:
                count += 1
        return count

    async def cleanup_expired(self) -> int:
        """Remove expired asset directories and return the number removed."""
        return await asyncio.to_thread(self._cleanup_expired_sync)

    async def delete_asset(self, user_id: str, asset_id: str) -> bool:
        """Delete one asset owned by the user; missing assets are already clean."""
        return await asyncio.to_thread(self._delete_asset_sync, user_id, asset_id)

    def _upload_solution_sync(self, user_id: str, zip_bytes: bytes) -> AssetMetadata:
        if len(zip_bytes) > MAX_ZIP_SIZE_BYTES:
            raise SessionAssetTooLargeError(
                f"solution zip exceeds {MAX_ZIP_SIZE_BYTES} bytes"
            )
        if self.count_user_assets(user_id) >= MAX_ASSETS_PER_USER:
            raise SessionAssetQuotaExceededError(
                f"user {user_id!r} has reached the session asset quota"
            )

        asset_id = self._new_asset_id(user_id)
        user_dir = self._user_dir(user_id)
        user_dir.mkdir(parents=True, exist_ok=True)
        tmp_dir = user_dir / f"{asset_id}.tmp"
        final_dir = user_dir / asset_id
        unpacked_dir = tmp_dir / "unpacked"

        try:
            if tmp_dir.exists() or final_dir.exists():
                raise SessionAssetArchiveError(f"session asset {asset_id!r} already exists")
            unpacked_dir.mkdir(parents=True)
            (tmp_dir / "source.zip").write_bytes(zip_bytes)
            unpacked_size, file_count = self._extract_zip(zip_bytes, unpacked_dir)
            manifest = self._load_manifest_for_upload(unpacked_dir)
            roles = [role.id for role in manifest.roles] or ["default"]

            now = datetime.now(UTC)
            metadata = AssetMetadata(
                asset_id=asset_id,
                user_id=user_id,
                solution_id=manifest.id,
                roles=roles,
                created_at=now.isoformat(),
                expires_at=(now + ASSET_TTL).isoformat(),
                size_bytes=len(zip_bytes),
                unpacked_size_bytes=unpacked_size,
                file_count=file_count,
            )
            self._write_metadata(tmp_dir, metadata)
            tmp_dir.rename(final_dir)
            return metadata
        except Exception:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise

    def _upload_solution_files_sync(
        self,
        user_id: str,
        files: list[tuple[str, str]],
    ) -> AssetMetadata:
        if not files:
            raise SessionAssetValidationError("solution files cannot be empty")
        if len(files) > MAX_FILE_COUNT:
            raise SessionAssetTooLargeError(
                f"solution exceeds {MAX_FILE_COUNT} files"
            )
        if self.count_user_assets(user_id) >= MAX_ASSETS_PER_USER:
            raise SessionAssetQuotaExceededError(
                f"user {user_id!r} has reached the session asset quota"
            )

        asset_id = self._new_asset_id(user_id)
        user_dir = self._user_dir(user_id)
        user_dir.mkdir(parents=True, exist_ok=True)
        tmp_dir = user_dir / f"{asset_id}.tmp"
        final_dir = user_dir / asset_id
        unpacked_dir = tmp_dir / "unpacked"
        total_size = 0
        seen_targets: set[Path] = set()

        try:
            if tmp_dir.exists() or final_dir.exists():
                raise SessionAssetArchiveError(
                    f"session asset {asset_id!r} already exists"
                )
            unpacked_dir.mkdir(parents=True)
            root = unpacked_dir.resolve()
            for raw_path, content in files:
                relative_path = self._safe_relative_path(raw_path, root)
                target = root / relative_path
                if target in seen_targets:
                    raise SessionAssetArchiveError(
                        f"solution contains duplicate file path {raw_path!r}"
                    )
                seen_targets.add(target)
                encoded = content.encode("utf-8")
                total_size += len(encoded)
                if total_size > MAX_UNPACKED_SIZE_BYTES:
                    raise SessionAssetTooLargeError(
                        f"solution exceeds {MAX_UNPACKED_SIZE_BYTES} bytes"
                    )
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(encoded)

            manifest = self._load_manifest_for_upload(unpacked_dir)
            roles = [role.id for role in manifest.roles] or ["default"]
            now = datetime.now(UTC)
            metadata = AssetMetadata(
                asset_id=asset_id,
                user_id=user_id,
                solution_id=manifest.id,
                roles=roles,
                created_at=now.isoformat(),
                expires_at=(now + ASSET_TTL).isoformat(),
                size_bytes=total_size,
                unpacked_size_bytes=total_size,
                file_count=len(files),
            )
            self._write_metadata(tmp_dir, metadata)
            tmp_dir.rename(final_dir)
            return metadata
        except SessionAssetError:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise
        except (OSError, UnicodeError) as exc:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise SessionAssetArchiveError(
                f"failed to store solution files: {exc}"
            ) from exc
        except Exception:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            raise

    def _extract_zip(self, zip_bytes: bytes, dest_dir: Path) -> tuple[int, int]:
        root = dest_dir.resolve()
        total_size = 0
        file_count = 0
        seen_targets: set[Path] = set()

        try:
            archive = zipfile.ZipFile(BytesIO(zip_bytes))
        except zipfile.BadZipFile as exc:
            raise SessionAssetArchiveError("uploaded solution is not a valid zip file") from exc

        with archive:
            for info in archive.infolist():
                if info.is_dir() or not self._is_regular_zip_entry(info):
                    continue

                relative_path = self._safe_relative_path(info.filename, root)
                target = root / relative_path
                if target in seen_targets:
                    raise SessionAssetArchiveError(
                        f"zip contains duplicate file path {info.filename!r}"
                    )
                seen_targets.add(target)

                file_count += 1
                if file_count > MAX_FILE_COUNT:
                    raise SessionAssetArchiveError(
                        f"solution zip exceeds {MAX_FILE_COUNT} files"
                    )

                target.parent.mkdir(parents=True, exist_ok=True)
                try:
                    with archive.open(info) as source, target.open("wb") as output:
                        while True:
                            chunk = source.read(COPY_CHUNK_SIZE)
                            if not chunk:
                                break
                            total_size += len(chunk)
                            if total_size > MAX_UNPACKED_SIZE_BYTES:
                                raise SessionAssetArchiveError(
                                    f"solution zip expands beyond "
                                    f"{MAX_UNPACKED_SIZE_BYTES} bytes"
                                )
                            output.write(chunk)
                except SessionAssetError:
                    raise
                except (OSError, RuntimeError, zipfile.BadZipFile) as exc:
                    raise SessionAssetArchiveError(
                        f"failed to extract zip entry {info.filename!r}: {exc}"
                    ) from exc

        return total_size, file_count

    def _safe_relative_path(self, filename: str, root: Path) -> Path:
        if "\\" in filename:
            raise SessionAssetArchiveError(f"solution file has unsafe path {filename!r}")
        normalized = filename.replace("\\", "/")
        windows_path = PureWindowsPath(filename)
        if (
            not normalized
            or normalized.startswith("/")
            or PurePosixPath(normalized).is_absolute()
            or windows_path.is_absolute()
            or windows_path.drive
        ):
            raise SessionAssetArchiveError(f"solution file has unsafe path {filename!r}")

        path = PurePosixPath(normalized)
        if not path.parts or ".." in path.parts:
            raise SessionAssetArchiveError(f"solution file has unsafe path {filename!r}")

        target = (root / Path(*path.parts)).resolve(strict=False)
        try:
            target.relative_to(root)
        except ValueError as exc:
            raise SessionAssetArchiveError(f"solution file has unsafe path {filename!r}") from exc
        return target.relative_to(root)

    def _is_regular_zip_entry(self, info: zipfile.ZipInfo) -> bool:
        mode = (info.external_attr >> 16) & 0o170000
        if mode == 0:
            return True
        return stat.S_ISREG(mode)

    def _load_manifest_for_upload(self, solution_dir: Path) -> Any:
        try:
            return load_manifest(solution_dir)
        except SolutionLoadError as exc:
            raise SessionAssetValidationError(str(exc)) from exc

    def _load_solution(self, solution_dir: Path) -> Solution:
        manifest = load_manifest(solution_dir)
        roles = _load_roles(solution_dir, manifest.roles)
        _validate_local_skill_refs(solution_dir, roles, manifest_version=manifest.manifest_version)
        validate_prefill_skills(manifest.imported_skills, roles)
        _validate_skill_collisions(solution_dir, manifest.imported_skills, roles)

        prompt_path = solution_dir / "AGENTS.md.j2"
        prompt_source = prompt_path.read_text(encoding="utf-8") if prompt_path.is_file() else ""
        default_role = roles[0] if len(roles) == 1 and roles[0].id == "default" else None
        if not prompt_source and default_role is not None and default_role.compiled_template is not None:
            role_prompt_path = default_role.setup_dir / "AGENTS.md.j2"
            prompt_source = (
                role_prompt_path.read_text(encoding="utf-8")
                if role_prompt_path.is_file()
                else ""
            )
        compiled_template = compile_template(
            prompt_source,
            name=str(prompt_path),
        )
        return Solution(
            manifest_id=manifest.id,
            name=manifest.name,
            version=manifest.version,
            layout_type=manifest.layout_type,
            description=manifest.description,
            initial_mode=manifest.initial_mode or (
                default_role.initial_mode if default_role is not None else None
            ),
            initial_message=manifest.initial_message or (
                default_role.initial_message if default_role is not None else None
            ),
            preview=manifest.preview or (default_role.preview if default_role is not None else None),
            imported_skills=manifest.imported_skills,
            skill_tools_enabled=manifest.skill_tools_enabled,
            discoverable=manifest.discoverable,
            roles=roles,
            data=manifest.data,
            ui_config=manifest.ui_config,
            source_dir=solution_dir.resolve(),
            compiled_template=compiled_template,
        )

    def _cleanup_expired_sync(self) -> int:
        removed = 0
        if not self._base_dir.is_dir():
            return 0

        for user_dir in self._base_dir.iterdir():
            if not user_dir.is_dir():
                continue
            for asset_dir in user_dir.iterdir():
                if not asset_dir.is_dir() or asset_dir.name.endswith(".tmp"):
                    continue
                metadata = self._read_metadata(asset_dir)
                if metadata is None or not self._is_expired(metadata):
                    continue
                try:
                    shutil.rmtree(asset_dir)
                except OSError:
                    logger.debug("failed to remove expired session asset %s", asset_dir, exc_info=True)
                    continue
                removed += 1
        return removed

    def _delete_asset_sync(self, user_id: str, asset_id: str) -> bool:
        asset_dir = self._asset_dir(user_id, asset_id)
        metadata = self._read_metadata(asset_dir)
        if metadata is None or metadata.user_id != user_id:
            return False
        try:
            shutil.rmtree(asset_dir)
        except OSError as exc:
            raise SessionAssetArchiveError(
                f"failed to delete session asset {asset_id!r}: {exc}"
            ) from exc
        return True

    def _new_asset_id(self, user_id: str) -> str:
        user_dir = self._user_dir(user_id)
        for _ in range(10):
            asset_id = uuid.uuid4().hex
            if not (user_dir / asset_id).exists() and not (user_dir / f"{asset_id}.tmp").exists():
                return asset_id
        raise SessionAssetArchiveError("failed to allocate a unique session asset id")

    def _user_dir(self, user_id: str) -> Path:
        if not self._safe_dir_name(user_id):
            raise SessionAssetNotFoundError(f"invalid user id {user_id!r}")
        return self._base_dir / user_id

    def _asset_dir(self, user_id: str, asset_id: str) -> Path:
        if not self._safe_dir_name(asset_id):
            raise SessionAssetNotFoundError(f"session asset {asset_id!r} not found")
        return self._user_dir(user_id) / asset_id

    def _safe_dir_name(self, value: str) -> bool:
        return bool(value) and "/" not in value and "\\" not in value and ".." not in value

    def _write_metadata(self, asset_dir: Path, metadata: AssetMetadata) -> None:
        payload = json.dumps(asdict(metadata), ensure_ascii=False, indent=2, sort_keys=True)
        (asset_dir / "metadata.json").write_text(payload + "\n", encoding="utf-8")

    def _read_metadata(self, asset_dir: Path) -> AssetMetadata | None:
        metadata_path = asset_dir / "metadata.json"
        if not metadata_path.is_file():
            return None
        try:
            raw = json.loads(metadata_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return None
        if not isinstance(raw, dict):
            return None
        try:
            return AssetMetadata(
                asset_id=str(raw["asset_id"]),
                user_id=str(raw["user_id"]),
                solution_id=str(raw["solution_id"]),
                roles=[str(role) for role in raw["roles"]],
                created_at=str(raw["created_at"]),
                expires_at=str(raw["expires_at"]),
                size_bytes=int(raw["size_bytes"]),
                unpacked_size_bytes=int(raw["unpacked_size_bytes"]),
                file_count=int(raw["file_count"]),
            )
        except (KeyError, TypeError, ValueError):
            return None

    def _is_expired(self, metadata: AssetMetadata) -> bool:
        try:
            expires_at = datetime.fromisoformat(metadata.expires_at)
        except ValueError:
            return True
        if expires_at.tzinfo is None:
            expires_at = expires_at.replace(tzinfo=UTC)
        return expires_at <= datetime.now(UTC)
