"""插件配置契约：包内 JSON Schema 声明 + 用户 Home 里的钥匙串文件。

配置的唯一权威位置是用户 Home 下的 ``~/.plugin/<plugin_id>/config.json``
(容器内 ``/root/.plugin/<plugin_id>/config.json``)。平台按 user_id + plugin ID
寻址，不按会话复制；``data/`` 归插件所有，平台不管理其内容。

包内声明文件是 ``cn.com.bladeai.agent/config.schema.json``，与既有的
``cn.com.bladeai.agent/mcp-auth.json`` 同一命名空间约定。没有该文件的插件沿用
原行为，不出现任何配置入口。
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import logging
import posixpath
import re
import secrets
import shlex
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from typing import Any, Callable, Protocol
from urllib.parse import urlsplit
from weakref import WeakValueDictionary

from jsonschema import Draft202012Validator
from jsonschema.exceptions import SchemaError
from referencing import Registry, Resource
from referencing.exceptions import Unresolvable
from referencing.jsonschema import DRAFT202012

from .._async_io import run_async_cancellation_safe, run_sync_cancellation_safe
from ..container_paths import CONTAINER_AGENT_HOME
from ..session_skill_mutation import SessionSkillMutationCoordinator
from .fetch import MISSING, PackageError, read_package_json
from .limits import LIMITS
from .plugin_mcp import AUTH_NAMESPACE

logger = logging.getLogger(__name__)

CONFIG_SCHEMA_RELATIVE = f"{AUTH_NAMESPACE}/config.schema.json"
CONFIG_HOME_DIRNAME = ".plugin"
CONFIG_FILE_NAME = "config.json"

# 前后端同一个 dialect：声明只能按 Draft 2020-12 解释，别的 draft 明确报错，
# 不做静默降级。
SUPPORTED_DIALECT = "https://json-schema.org/draft/2020-12/schema"

# $ref 只从已交付包内解析：合成一个只在包内有意义的基准 URI，不访问网络，
# 也不运行 schema 里的任何代码。用 https + `.invalid` 保留域而不是自造 scheme，
# 因为 urllib 只对已注册 scheme 做相对引用拼接，自造 scheme 下 "a.json" 会被
# 当成不透明 URI 原样返回，包内引用就永远解析不到。
_RESERVED_HOST = "blade-plugin.invalid"
_REVISION_PREFIX = "sha256:"
_MUTEX_TIMEOUT_SECONDS = 30.0
_MAX_REPORTED_ERRORS = 50
_POINTER_ESCAPE = str.maketrans({"~": "~0", "/": "~1"})

# 静态定位 writeOnly 时沿这些关键字继续往下看：它们都可能把 writeOnly 带到
# 一个平台无法用属性名表达的位置上。
_NAME_CLOSURE_KEYWORDS = (
    "$ref",
    "allOf",
    "anyOf",
    "oneOf",
    "items",
    "prefixItems",
    "additionalProperties",
    "patternProperties",
    "if",
    "then",
    "else",
    "not",
    "contains",
    "dependentSchemas",
    "unevaluatedProperties",
    "unevaluatedItems",
    "propertyNames",
)
_BRANCH_KEYWORDS = ("allOf", "anyOf", "oneOf")
# 这些关键字下面是数据而不是 schema，递归解析引用时必须跳过，否则一个恰好
# 长得像 $ref 的示例值会被当成坏引用。
_DATA_KEYWORDS = frozenset({"default", "examples", "enum", "const"})


class PluginConfigError(ValueError):
    """Machine-identifiable configuration failure with a redacted message."""

    code = "plugin_config_error"

    def __init__(self, message: str) -> None:
        super().__init__(message)
        self.message = message


class PluginConfigUnavailable(PluginConfigError):
    """The plugin ships no schema, or its package is not prepared locally."""

    code = "plugin_config_unavailable"


class PluginConfigUnsupported(PluginConfigError):
    """The declared schema cannot be interpreted safely."""

    code = "plugin_config_unsupported"


class PluginConfigConflict(PluginConfigError):
    """The submitted revision no longer matches the published file."""

    code = "plugin_config_conflict"

    def __init__(self, message: str, *, revision: str | None) -> None:
        super().__init__(message)
        self.revision = revision


class PluginConfigInvalid(PluginConfigError):
    """The merged document does not satisfy the declared schema."""

    code = "plugin_config_invalid"

    def __init__(self, errors: list[dict[str, str]]) -> None:
        super().__init__("配置未通过校验")
        self.errors = errors


class PluginConfigChannelError(PluginConfigError):
    """The user Home file channel is not usable for this session."""

    code = "plugin_config_channel_error"


def user_config_path(plugin: str) -> str:
    """Container-visible path of a plugin's user keychain file."""
    return f"{CONTAINER_AGENT_HOME}/{CONFIG_HOME_DIRNAME}/{plugin}/{CONFIG_FILE_NAME}"


def _pointer(parts: tuple[str, ...]) -> str:
    return "".join(f"/{part.translate(_POINTER_ESCAPE)}" for part in parts)


def _revision_of(payload: bytes) -> str:
    return _REVISION_PREFIX + hashlib.sha256(payload).hexdigest()


@dataclass(frozen=True, slots=True)
class ConfigSchema:
    """A package-declared configuration contract, ready to validate against."""

    #: Offline bundle shared by validation and the client form.
    document: dict[str, Any]
    #: Package-local references are expanded before sending to clients.
    declared: dict[str, Any]
    digest: str
    validator: Draft202012Validator
    resolver: Any


def _base_uri(plugin: str) -> str:
    return f"https://{_RESERVED_HOST}/{plugin}/{CONFIG_SCHEMA_RELATIVE}"


def _package_relative(uri: str, *, plugin: str) -> str:
    """Map a synthetic package URI back to a package-relative POSIX path."""
    parts = urlsplit(uri)
    if parts.scheme != "https" or parts.netloc != _RESERVED_HOST or parts.fragment:
        raise Unresolvable(uri)
    prefix = f"/{plugin}/"
    if not parts.path.startswith(prefix):
        raise Unresolvable(uri)
    relative = posixpath.normpath(parts.path[len(prefix):])
    if relative in ("", ".", "..") or relative.startswith("../"):
        raise Unresolvable(uri)
    if "\\" in relative or ":" in relative or relative.startswith("/"):
        raise Unresolvable(uri)
    return relative


def build_config_schema(document: object, package: Path, *, plugin: str) -> ConfigSchema:
    """Bind a declared schema to its package so ``$ref`` stays inside the package."""
    if not isinstance(document, dict):
        raise PluginConfigUnsupported("配置声明必须是 JSON object")
    dialect = document.get("$schema")
    if dialect is not None and not (
        isinstance(dialect, str) and dialect.rstrip("#") == SUPPORTED_DIALECT
    ):
        raise PluginConfigUnsupported("配置声明只支持 JSON Schema Draft 2020-12")

    base = _base_uri(plugin)
    # 我们用自己的基准解析包内引用：插件自报的 $id 可能指向公网，采用它会把
    # 相对引用整体带出包外。
    working = {key: value for key, value in document.items() if key != "$id"}
    working["$id"] = base

    def retrieve(uri: str) -> Resource:
        relative = _package_relative(uri, plugin=plugin)
        try:
            loaded = read_package_json(
                package, relative, cap=LIMITS.plugin_config_schema_bytes
            )
        except PackageError as exc:
            raise Unresolvable(uri) from exc
        if not isinstance(loaded, (dict, bool)):
            raise Unresolvable(uri)
        return DRAFT202012.create_resource(loaded)

    registry = Registry(retrieve=retrieve).with_resource(base, DRAFT202012.create_resource(working))
    digest = hashlib.sha256(
        json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    ).hexdigest()
    resolver = registry.resolver(base_uri=base)
    try:
        Draft202012Validator.check_schema(working)
        working = _resolve_all_refs(working, resolver)
        Draft202012Validator.check_schema(working)
    except (SchemaError, RecursionError) as exc:
        raise PluginConfigUnsupported("配置声明不是有效的 JSON Schema") from exc
    _assert_write_only_is_locatable(working)
    return ConfigSchema(
        document=working,
        declared=working,
        digest=digest,
        validator=Draft202012Validator(working, registry=registry),
        resolver=resolver,
    )


def _assert_write_only_is_locatable(node: Any, *, path: tuple[str, ...] = (), in_properties: bool = False) -> None:
    """Reject ``writeOnly`` we cannot pin to a concrete ``properties.<name>``.

    Anything else (``additionalProperties``/``patternProperties``/``items``…)
    would mean "some unknown key holds a secret", and a value we cannot locate
    is a value we could wrongly echo back. Refuse the schema instead.
    """
    if isinstance(node, dict):
        if node.get("writeOnly") is True and not in_properties:
            raise PluginConfigUnsupported(
                f"配置声明在 {_pointer(path) or '/'} 使用了平台无法定位的 writeOnly"
            )
        for key, value in node.items():
            if key == "properties" and isinstance(value, dict):
                for name, sub in value.items():
                    _assert_write_only_is_locatable(
                        sub, path=path + (key, str(name)), in_properties=True
                    )
            elif key not in _DATA_KEYWORDS and key != "properties":
                _assert_write_only_is_locatable(
                    value, path=path + (str(key),), in_properties=False
                )
    elif isinstance(node, list):
        for index, item in enumerate(node):
            _assert_write_only_is_locatable(
                item, path=path + (str(index),), in_properties=False
            )


def _resolve_all_refs(document: dict[str, Any], resolver: Any) -> dict[str, Any]:
    """Bundle a bounded schema for identical offline validation and rendering.

    Carry the resolver returned by lookup: references inside another file are
    relative to that file, not the original declaration. A depth/node budget
    also bounds recursive references and expansion of repeated references.
    """
    remaining = 4096
    maps = {"properties", "$defs", "definitions", "patternProperties", "dependentSchemas"}

    def walk(node: Any, current: Any, depth: int) -> Any:
        nonlocal remaining
        remaining -= 1
        if depth > 64 or remaining < 0:
            raise PluginConfigUnsupported("配置声明包含递归引用或超过展开上限")
        if isinstance(node, list):
            return [walk(item, current, depth + 1) for item in node]
        if not isinstance(node, dict):
            return node
        reference = node.get("$ref")
        target = None
        if isinstance(reference, str):
            try:
                resolved = current.lookup(reference)
            except Exception as exc:
                raise PluginConfigUnsupported(f"配置声明中的引用无法解析: {reference}") from exc
            target = walk(resolved.contents, resolved.resolver, depth + 1)
        result = {}
        for key, value in node.items():
            if key in {"$ref", "$id", "$defs", "definitions"}:
                continue
            if key in _DATA_KEYWORDS:
                result[key] = value
            elif key in maps and isinstance(value, dict):
                result[key] = {name: walk(sub, current, depth + 1) for name, sub in value.items()}
            else:
                result[key] = walk(value, current, depth + 1)
        if target is None:
            return result
        if isinstance(target, dict) and all(key not in target or target[key] == value for key, value in result.items()):
            return {**target, **result}
        return {"allOf": [target, result]}

    return walk(document, resolver, 0)


def _expand(nodes: list[Any], resolver: Any, *, name_closure: bool) -> list[dict[str, Any]]:
    """Flatten ``$ref`` and branch keywords into the flat list of subschemas."""
    out: list[dict[str, Any]] = []
    seen: set[int] = set()
    stack = [node for node in nodes if isinstance(node, dict)]
    while stack:
        node = stack.pop()
        if id(node) in seen:
            continue
        seen.add(id(node))
        out.append(node)
        reference = node.get("$ref")
        if isinstance(reference, str):
            try:
                stack.append(resolver.lookup(reference).contents)
            except Exception as exc:  # noqa: BLE001 - surfaced as a located schema problem
                raise PluginConfigUnsupported(
                    f"配置声明中的引用无法解析: {reference}"
                ) from exc
        for keyword in _BRANCH_KEYWORDS:
            branches = node.get(keyword)
            if isinstance(branches, list):
                stack.extend(branch for branch in branches if isinstance(branch, dict))
        if name_closure:
            for keyword in _NAME_CLOSURE_KEYWORDS:
                if keyword == "$ref":
                    continue
                value = node.get(keyword)
                if isinstance(value, dict):
                    stack.append(value)
                elif isinstance(value, list):
                    stack.extend(item for item in value if isinstance(item, dict))
    return out


def _secret_names(expanded: list[dict[str, Any]]) -> set[str]:
    """Property names that reachable subschemas mark ``writeOnly``.

    Deliberately conservative: a name collected from an unrelated ``oneOf``
    branch is masked too, because leaving a secret in the response is worse than
    hiding a same-named non-secret.
    """
    names: set[str] = set()
    for node in expanded:
        properties = node.get("properties")
        if not isinstance(properties, dict):
            continue
        for name, sub in properties.items():
            if isinstance(sub, dict) and sub.get("writeOnly") is True:
                names.add(str(name))
    return names


def _child_schemas(expanded: list[dict[str, Any]], key: str) -> list[Any]:
    children: list[Any] = []
    for node in expanded:
        properties = node.get("properties")
        if isinstance(properties, dict) and key in properties:
            children.append(properties[key])
        additional = node.get("additionalProperties")
        if isinstance(additional, dict):
            children.append(additional)
        patterns = node.get("patternProperties")
        if isinstance(patterns, dict):
            for pattern, sub in patterns.items():
                if not isinstance(sub, dict):
                    continue
                try:
                    matched = re.search(str(pattern), key) is not None
                except re.error:
                    matched = False
                if matched:
                    children.append(sub)
    return children


def _item_schemas(expanded: list[dict[str, Any]], index: int) -> list[Any]:
    children: list[Any] = []
    for node in expanded:
        items = node.get("items")
        if isinstance(items, dict):
            children.append(items)
        prefix = node.get("prefixItems")
        if isinstance(prefix, list) and index < len(prefix):
            children.append(prefix[index])
    return children


def mask_secrets(
    schema: ConfigSchema, values: Any
) -> tuple[Any, list[str]]:
    """Return the echo-safe copy of ``values`` plus the pointers holding secrets."""
    filled: list[str] = []

    def walk(value: Any, nodes: list[Any], path: tuple[str, ...]) -> Any:
        expanded = _expand(nodes, schema.resolver, name_closure=False)
        if isinstance(value, dict):
            secrets_here = _secret_names(_expand(nodes, schema.resolver, name_closure=True))
            masked: dict[str, Any] = {}
            for key, sub in value.items():
                child_path = path + (str(key),)
                if str(key) in secrets_here:
                    filled.append(_pointer(child_path))
                    continue
                masked[str(key)] = walk(
                    sub, _child_schemas(expanded, str(key)), child_path
                )
            return masked
        if isinstance(value, list):
            return [
                walk(item, _item_schemas(expanded, index), path + (str(index),))
                for index, item in enumerate(value)
            ]
        return value

    return walk(values, [schema.document], ()), sorted(set(filled))


_TYPE_LABELS = {
    "string": "文本",
    "number": "数字",
    "integer": "整数",
    "boolean": "是否",
    "null": "空值",
    "object": "对象",
    "array": "列表",
}


def _error_message(error: Any) -> str:
    """Human message built only from the schema side, never the user's value."""
    validator = getattr(error, "validator", "")
    expected = getattr(error, "validator_value", None)
    if validator == "required":
        return "缺少必填项"
    if validator == "type":
        names = expected if isinstance(expected, list) else [expected]
        labels = [_TYPE_LABELS.get(str(name), str(name)) for name in names]
        return f"应为{' 或 '.join(labels)}"
    if validator == "enum":
        return "取值不在允许的选项内"
    if validator == "const":
        return "取值与固定要求不一致"
    if validator == "minLength":
        return f"不能短于 {expected} 个字符"
    if validator == "maxLength":
        return f"不能长于 {expected} 个字符"
    if validator == "minItems":
        return f"至少需要 {expected} 项"
    if validator == "maxItems":
        return f"最多 {expected} 项"
    if validator == "minimum":
        return f"不能小于 {expected}"
    if validator == "maximum":
        return f"不能大于 {expected}"
    if validator == "exclusiveMinimum":
        return f"必须大于 {expected}"
    if validator == "exclusiveMaximum":
        return f"必须小于 {expected}"
    if validator == "pattern":
        return "格式不符合要求"
    if validator == "format":
        return "格式不符合要求"
    if validator == "oneOf":
        return "不满足任一允许的填写方式"
    if validator in ("anyOf", "allOf"):
        return "不满足要求的组合"
    if validator == "additionalProperties":
        return "包含声明之外的字段"
    if validator == "uniqueItems":
        return "存在重复项"
    return "不符合配置声明的要求"


def validation_errors(
    schema: ConfigSchema, document: Any, *, base: tuple[str, ...] = ()
) -> list[dict[str, str]]:
    """Located, deduplicated, value-free validation errors."""
    collected: dict[str, str] = {}
    try:
        raw_errors = list(islice(schema.validator.iter_errors(document), _MAX_REPORTED_ERRORS))
    except PluginConfigUnsupported:
        raise
    except Exception as exc:  # noqa: BLE001 - $ref 解析失败是声明问题，不是 500
        raise PluginConfigUnsupported("配置声明中的引用无法解析") from exc
    for error in raw_errors:
        parts = base + tuple(str(part) for part in error.absolute_path)
        if getattr(error, "validator", "") == "required":
            # Point at the missing children instead of the object that lost
            # them: the form needs a field to highlight.
            missing = [name for name in error.validator_value if name not in error.instance]
            if not isinstance(missing, list):
                missing = []
            for name in missing:
                collected.setdefault(_pointer(parts + (str(name),)), "缺少必填项")
            continue
        collected.setdefault(_pointer(parts) or "/", _error_message(error))
    return [
        {"path": path, "message": message}
        for path, message in sorted(collected.items())[:_MAX_REPORTED_ERRORS]
    ]


class PluginConfigChannel(Protocol):
    """Async byte access to the user's Home as the plugin's runtime sees it."""

    async def read_bytes(self, path: str) -> bytes | None: ...

    async def write_atomic(self, path: str, content: bytes) -> None: ...


class SandboxUserHomeChannel:
    """User Home file channel backed by a session's sandbox execution runtime.

    Paths are container-absolute (``/root/.plugin/...``), so they land in the
    same Home the plugin reads whether that Home is a host bind mount or a
    persistent volume — the platform never writes a same-named host directory
    that the user's container cannot see.
    """

    def __init__(self, runtime: Any, *, timeout: float = 30.0) -> None:
        self._runtime = runtime
        self._timeout = timeout

    async def read_bytes(self, path: str) -> bytes | None:
        try:
            return await self._runtime.read_file_bytes(
                path, max_bytes=LIMITS.plugin_config_bytes
            )
        except FileNotFoundError:
            return None
        except Exception as exc:
            raise PluginConfigChannelError("用户配置文件过大或不可读") from exc

    async def write_atomic(self, path: str, content: bytes) -> None:
        parent, _, name = path.rpartition("/")
        if not parent or not name:
            raise PluginConfigChannelError("插件配置路径无效")
        temporary = f"{parent}/.{name}.{secrets.token_hex(8)}.tmp"
        try:
            await self._runtime.write_file(temporary, content.decode("utf-8"))
            result = await self._runtime.run_command(
                f"mv -f -- {shlex.quote(temporary)} {shlex.quote(path)}",
                cwd=CONTAINER_AGENT_HOME,
                timeout=self._timeout,
            )
            if result.timed_out or result.exit_code != 0:
                raise PluginConfigChannelError("用户配置发布失败")
        except Exception as exc:
            with contextlib.suppress(Exception):
                await self._runtime.run_command(
                    f"rm -f -- {shlex.quote(temporary)}",
                    cwd=CONTAINER_AGENT_HOME,
                    timeout=self._timeout,
                )
            raise PluginConfigChannelError("用户配置写入或发布失败") from exc


@dataclass(frozen=True, slots=True)
class PluginConfigState:
    state: str
    reason: str | None
    schema: dict[str, Any] | None
    values: dict[str, Any]
    write_only: list[str]
    revision: str | None
    errors: list[dict[str, str]]

    def as_dict(self) -> dict[str, Any]:
        return {
            "state": self.state,
            "reason": self.reason,
            "schema": self.schema,
            "values": self.values,
            "write_only": self.write_only,
            "revision": self.revision,
            "errors": self.errors,
        }


_NOT_REQUIRED = PluginConfigState(
    state="not_required",
    reason=None,
    schema=None,
    values={},
    write_only=[],
    revision=None,
    errors=[],
)


class PluginConfigService:
    """Read and publish one user's plugin configuration.

    ``channel_for`` and ``lock_root_for`` come from the Engine: the file channel
    is the session runtime's real Home channel, and the lock root is the
    cross-worker mutual exclusion for that user.
    """

    def __init__(
        self,
        *,
        store_for: Callable[[str], Any],
        channel_for: Callable[[str], PluginConfigChannel | None],
        lock_root_for: Callable[[str], Path | None],
    ) -> None:
        self._store_for = store_for
        self._channel_for = channel_for
        self._lock_root_for = lock_root_for
        self._schemas: dict[tuple[str, str, str], ConfigSchema | None] = {}
        self._intra_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()

    # ------------------------------------------------------------ 声明

    def declare(self, session_id: str, plugin: str) -> str:
        """Local-only view for lists: no sandbox start, no package download.

        A cached digest answers without touching the package at all, so a list
        of N plugins costs nothing more than N metadata lookups.
        """
        try:
            store = self._store_for(session_id)
            store.validate_resource_name("plugins", plugin)
            record = store.get("plugins", plugin)
            if record is None:
                return "unchecked"
            schema = self._load_schema(
                store.dir("plugins", plugin), plugin, digest=str(getattr(record, "digest", "") or "")
            )
        except (PluginConfigError, PackageError, OSError):
            return "error"
        return "unchecked" if schema is not None else "not_required"

    async def state_for_activation(self, session_id: str, plugin: str) -> str:
        """Readiness of the user's configuration, for the activation path.

        Declaration/channel failures report ``error`` so the activation caller
        can keep the plugin pending without starting its runtime components.
        """
        try:
            return (await self.read(session_id, plugin)).state
        except PluginConfigError:
            logger.warning("plugin %s configuration unreadable", plugin, exc_info=True)
            return "error"

    async def read(self, session_id: str, plugin: str) -> PluginConfigState:
        package, digest = self._package_dir(session_id, plugin)
        try:
            schema = await asyncio.to_thread(
                self._load_schema, package, plugin, digest=digest
            )
            if schema is None:
                return _NOT_REQUIRED
            channel = self._channel(session_id)
            stored = await self._read_stored(channel, plugin)
            return await asyncio.to_thread(self._describe, schema, stored)
        except PluginConfigUnsupported as exc:
            # 声明不可用时返回可定位的状态，由激活入口保留待配置状态。
            logger.warning("plugin %s config declaration rejected: %s", plugin, exc)
            return PluginConfigState(
                state="error",
                reason=str(exc),
                schema=None,
                values={},
                write_only=[],
                revision=None,
                errors=[],
            )

    async def update(
        self,
        session_id: str,
        plugin: str,
        *,
        expected_revision: str | None,
        set_values: list[dict[str, Any]],
        remove: list[str],
    ) -> PluginConfigState:
        package, digest = self._package_dir(session_id, plugin)
        schema = await asyncio.to_thread(self._load_schema, package, plugin, digest=digest)
        if schema is None:
            raise PluginConfigUnavailable("该插件没有声明配置")
        channel = self._channel(session_id)
        async with self._mutex(session_id, plugin):
            stored = await self._read_stored(channel, plugin)
            if expected_revision != stored.revision:
                raise PluginConfigConflict("配置已被其他修改更新", revision=stored.revision)
            merged = await asyncio.to_thread(
                _apply_operations, stored.document, set_values, remove, schema
            )
            errors = await asyncio.to_thread(validation_errors, schema, merged)
            if errors:
                raise PluginConfigInvalid(errors)
            payload = json.dumps(merged, ensure_ascii=False, indent=2).encode("utf-8") + b"\n"
            if len(payload) > LIMITS.plugin_config_bytes:
                raise PluginConfigInvalid(
                    [{"path": "/", "message": "配置内容超过大小上限"}]
                )
            await run_async_cancellation_safe(channel.write_atomic(user_config_path(plugin), payload))
            revision = _revision_of(payload)
        stored = _Stored(revision=revision, document=merged)
        return await asyncio.to_thread(self._describe, schema, stored)

    # ------------------------------------------------------------ 内部

    def _store(self, session_id: str) -> Any:
        return self._store_for(session_id)

    def _package_dir(self, session_id: str, plugin: str) -> tuple[Path, str]:
        """Return the prepared package directory and its published digest."""
        store = self._store(session_id)
        store.validate_resource_name("plugins", plugin)
        record = store.get("plugins", plugin)
        if record is None:
            raise PluginConfigUnavailable("插件尚未准备，请先激活")
        return store.dir("plugins", plugin), str(getattr(record, "digest", "") or "")

    def _load_schema(
        self, package: Path, plugin: str, *, digest: str = ""
    ) -> ConfigSchema | None:
        """Parse (and cache) the package-declared contract.

        The cache key is the published package digest, so re-listing does not
        read the declaration file again and a package update invalidates it by
        construction. Secrets never enter this cache.
        """
        # 键里同时带会话包目录与 digest：digest 变化即失效，而不同会话各自的
        # 已准备包不会被彼此的缓存命中（同名不同内容的包在真实链路里不会出现，
        # 但缓存不应该把这件事当成前提）。
        key = (plugin, str(package), digest)
        if key in self._schemas:
            return self._schemas[key]
        try:
            document = read_package_json(
                package, CONFIG_SCHEMA_RELATIVE, cap=LIMITS.plugin_config_schema_bytes
            )
        except PackageError as exc:
            raise PluginConfigUnsupported("配置声明不可读") from exc
        schema = (
            None
            if document is MISSING
            else build_config_schema(document, package, plugin=plugin)
        )
        if len(self._schemas) > 256:
            self._schemas.clear()
        self._schemas[key] = schema
        return schema

    def _channel(self, session_id: str) -> PluginConfigChannel:
        channel = self._channel_for(session_id)
        if channel is None:
            raise PluginConfigChannelError("当前运行环境暂不支持插件配置")
        return channel

    async def _read_stored(self, channel: PluginConfigChannel, plugin: str) -> "_Stored":
        raw = await channel.read_bytes(user_config_path(plugin))
        if raw is None:
            return _Stored(revision=None, document={})
        try:
            parsed = json.loads(raw)
        except (ValueError, UnicodeError, RecursionError) as exc:
            raise PluginConfigInvalid(
                [{"path": "/", "message": "当前配置文件不是合法 JSON，请修改或删除该文件"}]
            ) from exc
        if not isinstance(parsed, dict):
            raise PluginConfigInvalid(
                [{"path": "/", "message": "当前配置不是 JSON object"}]
            )
        return _Stored(revision=_revision_of(raw), document=parsed)

    def _describe(self, schema: ConfigSchema, stored: "_Stored") -> PluginConfigState:
        errors = validation_errors(schema, stored.document)
        masked, write_only = mask_secrets(schema, stored.document)
        return PluginConfigState(
            state="required" if errors or stored.revision is None else "configured",
            reason=None,
            schema=schema.declared,
            values=masked if isinstance(masked, dict) else {},
            write_only=write_only,
            revision=stored.revision,
            errors=errors,
        )

    @contextlib.asynccontextmanager
    async def _mutex(self, session_id: str, plugin: str):
        root = self._lock_root_for(session_id)
        if root is None:
            yield
            return
        key = f"{root}/{plugin}"
        lock = self._intra_locks.get(key)
        if lock is None:
            lock = asyncio.Lock()
            self._intra_locks[key] = lock
        async with lock:
            acquired: list[int] = []
            def acquire() -> None:
                acquired.append(_acquire_flock(Path(key)))
            try:
                await run_sync_cancellation_safe(acquire)
                yield
            finally:
                if acquired:
                    await run_sync_cancellation_safe(_release_flock, acquired[0], Path(key))


@dataclass(frozen=True, slots=True)
class _Stored:
    revision: str | None
    document: dict[str, Any]


def _acquire_flock(lock_root: Path) -> int:
    """Take the platform-wide (user, plugin) lock in a worker thread."""
    lock_root.parent.mkdir(parents=True, exist_ok=True)
    return SessionSkillMutationCoordinator._acquire_file_lock(
        SessionSkillMutationCoordinator.lock_path(lock_root),
        lock_root,
        _MUTEX_TIMEOUT_SECONDS,
        _MUTEX_TIMEOUT_SECONDS,
    )


def _release_flock(fd: int, lock_root: Path) -> None:
    SessionSkillMutationCoordinator._release_file_lock(
        fd, SessionSkillMutationCoordinator.lock_path(lock_root)
    )


def _split_pointer(value: str) -> list[str]:
    if value == "":
        return []
    if not value.startswith("/"):
        raise PluginConfigInvalid([{"path": value, "message": "字段路径必须以 / 开头"}])
    if re.search(r"~(?![01])", value):
        raise PluginConfigInvalid([{"path": value, "message": "字段路径包含无效转义"}])
    return [part.replace("~1", "/").replace("~0", "~") for part in value[1:].split("/")]


def _index_of(part: str, path: str) -> int:
    if not re.fullmatch(r"0|[1-9][0-9]*", part):
        raise PluginConfigInvalid([{"path": path, "message": "列表字段路径必须是下标"}])
    return int(part)


def _descend(container: Any, part: str, path: str, *, array: bool) -> Any:
    """Create missing containers using the schema, including appended list items."""
    if isinstance(container, list):
        position = _index_of(part, path)
        if position == len(container):
            container.append([] if array else {})
        if not 0 <= position < len(container):
            raise PluginConfigInvalid([{"path": path, "message": "列表下标超出范围"}])
        return container[position]
    if isinstance(container, dict):
        if part not in container:
            container[part] = [] if array else {}
        return container[part]
    raise PluginConfigInvalid([{"path": path, "message": "字段路径与现有结构冲突"}])


def _assign(container: Any, part: str, value: Any, path: str) -> None:
    if isinstance(container, list):
        position = _index_of(part, path)
        if position == len(container):
            container.append(value)
            return
        if not 0 <= position < len(container):
            raise PluginConfigInvalid([{"path": path, "message": "列表下标超出范围"}])
        container[position] = value
        return
    if isinstance(container, dict):
        container[part] = value
        return
    raise PluginConfigInvalid([{"path": path, "message": "字段路径与现有结构冲突"}])


def _apply_operations(
    document: dict[str, Any],
    set_values: list[dict[str, Any]],
    remove: list[str],
    schema: ConfigSchema,
) -> dict[str, Any]:
    """Merge explicit set/remove operations into a copy of the stored document.

    JSON Pointer paths address objects and list elements alike, so a single
    field of an array item can be changed without re-sending the whole array —
    which is the only safe way to touch an array whose items hold secrets.
    """
    merged = json.loads(json.dumps(document, ensure_ascii=False))
    for operation in set_values:
        path = operation.get("path")
        if not isinstance(path, str):
            raise PluginConfigInvalid([{"path": "/", "message": "字段路径必须是字符串"}])
        parts = _split_pointer(path)
        if not parts:
            raise PluginConfigInvalid([{"path": "/", "message": "不能整体替换配置"}])
        target: Any = merged
        nodes: list[Any] = [schema.document]
        for part in parts[:-1]:
            expanded = _expand(nodes, schema.resolver, name_closure=False)
            nodes = _item_schemas(expanded, _index_of(part, path)) if isinstance(target, list) else _child_schemas(expanded, part)
            child_types = [node.get("type") for node in _expand(nodes, schema.resolver, name_closure=False)]
            array = any(item == "array" or isinstance(item, list) and "array" in item for item in child_types)
            target = _descend(target, part, path, array=array)
        _assign(target, parts[-1], operation.get("value"), path)
    for path in remove:
        parts = _split_pointer(path)
        if not parts:
            raise PluginConfigInvalid([{"path": "/", "message": "不能整体删除配置"}])
        target: Any = merged
        for part in parts[:-1]:
            if isinstance(target, dict):
                target = target.get(part)
            elif isinstance(target, list) and part.isdigit() and int(part) < len(target):
                target = target[int(part)]
            else:
                target = None
                break
        if target is None:
            continue
        last = parts[-1]
        if isinstance(target, list):
            position = _index_of(last, path) if last.isdigit() else -1
            if 0 <= position < len(target):
                del target[position]
            continue
        if isinstance(target, dict):
            target.pop(last, None)
    return merged


__all__ = [
    "CONFIG_SCHEMA_RELATIVE",
    "ConfigSchema",
    "PluginConfigChannel",
    "PluginConfigChannelError",
    "PluginConfigConflict",
    "PluginConfigError",
    "PluginConfigInvalid",
    "PluginConfigService",
    "PluginConfigState",
    "PluginConfigUnavailable",
    "PluginConfigUnsupported",
    "SandboxUserHomeChannel",
    "build_config_schema",
    "mask_secrets",
    "user_config_path",
    "validation_errors",
]
