"""Published app service for Vibe Coding V2."""

from __future__ import annotations

import errno
import fnmatch
import asyncio
import hashlib
import io
import logging
import os
import re
import shutil
import time
import uuid
import zipfile
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import yaml
from dockerfile_parse import DockerfileParser

from blade_agent.host import app_domain
from blade_agent.host.agent_board import AgentBoardProject, AgentBoardStore
from blade_agent.host.deploy import DeployRecord
from blade_agent.host.deploy import DeployStatus
from blade_agent.host.llm.config import EngineConfig
from blade_agent.host.service_endpoints import public_service_url

from .blade_os_client import BladeOsClient, BladeOsResult

logger = logging.getLogger(__name__)

MANIFEST_FILE = "blade-app.yaml"
DEFAULT_ICON = "🧩"
FORCED_EXCLUDE_PATTERNS = (
    ".git",
    ".git/**",
    "__pycache__",
    "__pycache__/**",
    "*.pyc",
    "*.log",
    ".DS_Store",
    ".home",
    ".home/**",
    ".code_templates",
    ".code_templates/**",
)
BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS = (
    ".venv",
    ".venv/**",
    "*/.venv",
    "*/.venv/**",
    "deploy/*.zip",
    "pb_data",
    "pb_data/**",
    "*/pb_data",
    "*/pb_data/**",
    ".pb",
    ".pb/**",
    "*/.pb",
    "*/.pb/**",
)
MANIFEST_DISCOVERY_PRUNE_DIRS = frozenset({
    ".git",
    "__pycache__",
    "node_modules",
    ".venv",
    "venv",
    ".code_templates",
    ".home",
    "dist",
    "build",
    ".next",
    ".nuxt",
})
_OS_APP_ID_RE = re.compile(r"^[a-z][a-z0-9-]{1,63}$")
_OS_APP_SAFE_RE = re.compile(r"[^a-z0-9-]+")
_PUBLIC_URL_NAME_RE = re.compile(r"^[a-z][a-z0-9-]{0,23}$")


def _normalize_volume_path(raw: str) -> str:
    path = raw.removeprefix("./")
    return path


class PublishError(ValueError):
    """Business error that should be returned to users as a readable message."""


class BladeOsUnreachableError(PublishError):
    """Blade OS 请求本身失败(网络/超时)——不代表部署真的不存在或失败，调用方
    (deploy 技能)不应据此判断部署失败去重新 up，见 deploy SKILL.md。"""


class BladeOsUpstreamError(PublishError):
    """Blade OS 返回 5xx/鉴权失败/参数错误——服务端自身有问题，同样不代表部署失败。"""


class BladeOsDeployNotFoundError(PublishError):
    """Blade OS 确认查询成功、且确实没有这个部署记录。"""


class PublishProjectRequiredError(PublishError):
    """当前会话没有关联任何软件工厂项目，上线/查询判定所需的身份(project_id)
    没有依据——需要先建好项目再重试，这是可以由 agent 自行修复的前置条件，
    不是"部署失败"也不是"blade-os 出问题"。"""


SUPPORTED_MANIFEST_VERSIONS = {1}


@dataclass(frozen=True, slots=True)
class AppManifest:
    name: str
    start: str
    port: int
    icon: str = DEFAULT_ICON
    open_in: str = "newTab"
    include: tuple[str, ...] = ()
    exclude: tuple[str, ...] = ()
    version: int = 1
    volumes: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class PublishResult:
    session_id: str
    app_name: str
    url: str
    host_port: int
    status: str
    os_registered: bool
    is_redeploy: bool = False
    os_reason: str = "未配置"


@dataclass(frozen=True, slots=True)
class BladeOsDeployResult:
    """deploy skill 打包上传给 blade-os 之后的即时响应(blade-os 侧仍在异步上线)。"""

    id: str
    name: str
    status: str
    service_url: str | None = None
    # 沙盒自己想 curl 验证效果时该用这个,不是 service_url——见 _sandbox_verify_url。
    verify_url: str | None = None
    # 配了 BLADE_APP_DOMAIN 时的对外访问地址({short_id}.<域名> 或 {url_name}-{short_id}.<域名>),
    # 给用户浏览器用——deploy skill 回执时优先报它。没配域名则为 None,回退 service_url。
    # service_url 仍是 loopback 地址(verify_url 依赖它、宿主浏览器直连也用它),不被顶替。
    external_url: str | None = None
    # 落在项目 deploy/ 目录下的归档副本，项目内相对路径（如 "deploy/my-app-a1b2c3.zip"）。
    # 出现在"项目文件"面板里，可以自己下载去手动部署；项目本身被删除时随之一起删除，
    # 不需要单独清理。写入失败时为 None，不影响本次部署本身。
    archive_path: str | None = None


@dataclass(frozen=True, slots=True)
class DeployComposeParams:
    """blade-cli 参数化上线用的结构化输入——开发者/智能体不用手写
    ``deploy/docker-compose.yaml``/``deploy/meta.yaml``，服务端在打包这一刻
    根据这几个字段直接生成，磁盘上这两个文件（如果还存在）一律不采信。

    ``container_port``/``host_port``：容器内进程实际监听的端口 / 要发布到
    宿主机的端口（后者一般是 ``blade app deploy pick-port`` 现测出来的真实
    空闲端口）。``build_context``/``dockerfile``：跟手写 compose 时的语义
    完全一致，``Dockerfile`` 本身还是开发者/智能体自己写，这里只是告诉生成器
    去哪找。``persist_container_path`` 给了就自动挂一个具名卷（不采信、也不
    提供指定宿主机路径的选项——见 report.html 问题二对 volumes 字段的分析），
    必须是容器内的绝对路径（docker volumes 挂载目标本身的语义要求）。
    """

    container_port: int
    host_port: int
    build_context: str = ".."
    dockerfile: str = "deploy/Dockerfile"
    command: str | None = None
    environment: dict[str, str] = field(default_factory=dict)
    persist_container_path: str | None = None
    health_check_path: str = "/"

    def __post_init__(self) -> None:
        for label, port in (("container_port", self.container_port), ("host_port", self.host_port)):
            if not isinstance(port, int) or isinstance(port, bool) or not (1 <= port <= 65535):
                raise PublishError(f"{label} 不是合法端口号: {port!r}")
        if not self.dockerfile or "\x00" in self.dockerfile:
            raise PublishError("dockerfile 路径不合法")
        # build_context/dockerfile 必须是相对路径：它们最终要在这份归档打包上传
        # 之后、在 blade-os 那台机器上被 docker 解析，那时候沙盒本地的绝对路径
        # 早就不存在了。绝对路径还有另一个更隐蔽的坑——Path 的 / 运算符对绝对
        # 路径右操作数会直接丢弃左边（``compose_dir / "/abs/path"`` 等于
        # ``Path("/abs/path")``），_build_blade_os_archive 里基于 build_context
        # 解析 dockerfile 位置的包含性校验会被绕过：一个恰好落在项目目录内的
        # 绝对路径能通过校验，但写进 compose 文件的还是这个绝对路径本身，一样
        # 在 blade-os 那边找不到（Codex review 指出的真实问题，不是靠"凑巧在
        # 项目目录内所以校验能过"就代表这个值真的能用）。
        for label, value in (("build_context", self.build_context), ("dockerfile", self.dockerfile)):
            if Path(value).is_absolute():
                raise PublishError(f"{label} 必须是相对路径，不能是绝对路径：{value!r}")
        # persist_container_path 反过来必须是绝对路径——它是 docker volumes 挂载的
        # 容器内目标路径，docker 语义要求这一侧必须是绝对路径，相对路径
        # （比如 "data"）能通过这里的校验、也能生成语法合法的 compose，但
        # 只会在 blade-os 真正创建容器那一步才报错（Codex review 指出的真实问题）。
        if self.persist_container_path is not None and not self.persist_container_path.startswith("/"):
            raise PublishError(
                f"persist_container_path 必须是容器内的绝对路径：{self.persist_container_path!r}",
            )
        if self.health_check_path and not self.health_check_path.startswith("/"):
            object.__setattr__(self, "health_check_path", f"/{self.health_check_path}")


def _escape_compose_dollar(value: str) -> str:
    """docker compose 对 YAML 里的字符串标量做 ``${VAR}``/``$VAR`` 插值替换
    （读取 host 的环境变量/.env），字面 ``$`` 要写成 ``$$`` 才能保留原样——不转义
    的话，一个恰好含 ``$`` 的启动命令或环境变量值（比如随机生成的密码里带
    ``$``）会被 compose 在部署主机上悄悄替换掉，应用收到的实际值就不是调用方
    传进来的那个了。"""
    return value.replace("$", "$$")


def _persist_volume_name(container_path: str) -> str:
    """docker volume 名字派生自挂载路径的最后一段（比如 ``/app/pb_data`` ->
    ``pb_data``），不写死成固定的 ``data``——同一个应用先后经过手写 compose 和
    参数化流程（或者反过来）时，只要两边容器内挂载路径一致，卷名也必须一致，
    不然 docker 会当成完全不同的两个卷：旧卷（记录、上传文件、超管凭据等真实
    数据）在切换的那一次直接失联，新卷从空白开始，表现为"数据全部丢失"
    （Codex review 指出的真实问题：PocketBase 骨架的手写 compose 声明的卷名是
    ``pb_data``，参数化流程之前固定生成 ``data``，跟骨架已经在跑的项目对不上）。
    最后一段不是合法卷名字符（比如就是根路径 ``/``）时退回 ``data``。"""
    name = container_path.rstrip("/").rsplit("/", 1)[-1]
    safe = re.sub(r"[^a-zA-Z0-9_.-]", "-", name).strip("-_.")
    return safe or "data"


def _render_compose_yaml(params: DeployComposeParams) -> str:
    # 字面 $ 转义要统一套在每一个写进 compose 文件的调用方结构化字符串值上
    # （command/environment 之外，build_context/dockerfile/持久化路径同样是
    # compose 会做 ${VAR} 插值解析的字符串标量），不能只挑几个字段做，漏一个
    # 都是同一类"部署主机悄悄替换调用方的值"的问题。
    service: dict[str, Any] = {
        "build": {
            "context": _escape_compose_dollar(params.build_context),
            "dockerfile": _escape_compose_dollar(params.dockerfile),
        },
        "ports": [f"{params.host_port}:{params.container_port}"],
        "restart": "unless-stopped",
    }
    if params.command:
        service["command"] = _escape_compose_dollar(params.command)
    if params.environment:
        service["environment"] = {
            k: _escape_compose_dollar(v) for k, v in params.environment.items()
        }
    compose: dict[str, Any] = {"services": {"app": service}}
    if params.persist_container_path:
        volume_name = _persist_volume_name(params.persist_container_path)
        service["volumes"] = [
            {
                "type": "volume",
                "source": volume_name,
                "target": _escape_compose_dollar(params.persist_container_path),
            },
        ]
        compose["volumes"] = {volume_name: {}}
    return yaml.safe_dump(compose, allow_unicode=True, sort_keys=False)


def _render_meta_dict(params: DeployComposeParams) -> dict[str, Any]:
    return {
        "install_required": True,
        "health_check": {
            "type": "http",
            "target": f"http://127.0.0.1:{params.host_port}{params.health_check_path}",
            "expected_status": 200,
            "interval_seconds": 10,
            "timeout_seconds": 3,
            "retries": 3,
            "start_period_seconds": 15,
        },
    }


def _normalize_public_url_name(url_name: str | None) -> str | None:
    raw = (url_name or "").strip()
    if not raw:
        return None
    normalized = _OS_APP_SAFE_RE.sub("-", raw.lower()).strip("-")
    if not normalized or not _PUBLIC_URL_NAME_RE.fullmatch(normalized):
        raise PublishError("URL 名称只能使用 1-24 位英文小写字母、数字和连字符，且必须以字母开头")
    return normalized


_LOOPBACK_HOST_RE = re.compile(r"^(https?://)(127\.0\.0\.1|localhost)(:|/|$)")


def _sandbox_verify_url(service_url: str | None) -> str | None:
    """``service_url`` 是给宿主机浏览器用的(比如 ``http://127.0.0.1:<port>/``)，deploy
    skill 自己在沙盒容器里 curl 验证部署是否成功时不能直接拿它用——127.0.0.1/localhost
    在沙盒自己的网络命名空间里指的是沙盒自己，连不到宿主机，会一直 connection
    refused，被误判成部署失败反复重新部署/重启(实测踩过)。沙盒要连宿主机发布出来的
    端口得用 ``host.docker.internal``，这里替 skill 把换算做掉，直接返回一个沙盒里能用
    的地址，不指望它自己记得换算规则。"""
    if not service_url:
        return None
    return _LOOPBACK_HOST_RE.sub(r"\1host.docker.internal\3", service_url)


def generate_os_app_id(session_id: str, app_name: str = "") -> str:
    raw = f"{session_id.strip()}-{app_name.strip()}" if app_name.strip() else session_id.strip()
    normalized = _OS_APP_SAFE_RE.sub("-", raw.lower()).strip("-")
    max_plain_base_len = 64 - len("blade-app-")
    changed = (
        normalized != raw.lower()
        or not normalized[:1].isalpha()
        or len(normalized) > max_plain_base_len
    )
    short_hash = hashlib.sha1(raw.encode("utf-8")).hexdigest()[:6]
    if changed:
        suffix = f"-{short_hash}"
    else:
        suffix = ""
    max_base_len = 64 - len("blade-app-") - len(suffix)
    base = (normalized or "app")[:max_base_len].strip("-") or "app"
    os_app_id = f"blade-app-{base}{suffix}"
    if not _OS_APP_ID_RE.fullmatch(os_app_id):
        fallback_base = f"app-{short_hash}"
        os_app_id = f"blade-app-{fallback_base}"
    return os_app_id[:64]


def _as_non_empty_str(data: dict[str, Any], key: str, label: str) -> str:
    value = data.get(key)
    if not isinstance(value, str) or not value.strip():
        raise PublishError(f"清单缺少必填字段：{label}")
    return value.strip()


def _as_str_tuple(data: dict[str, Any], key: str) -> tuple[str, ...]:
    value = data.get(key)
    if value is None:
        return ()
    if not isinstance(value, list) or any(not isinstance(item, str) or not item.strip() for item in value):
        raise PublishError(f"清单字段 {key} 必须是字符串列表")
    return tuple(item.strip() for item in value)


def _manifest_candidates(workspace: Path) -> list[Path]:
    root_manifest = workspace / MANIFEST_FILE
    if root_manifest.is_file():
        return [root_manifest]
    candidates: list[Path] = []
    try:
        for root, dirs, files in workspace.walk():
            dirs[:] = [
                dirname
                for dirname in dirs
                if not dirname.startswith(".") and dirname not in MANIFEST_DISCOVERY_PRUNE_DIRS
            ]
            if MANIFEST_FILE not in files:
                continue
            path = root / MANIFEST_FILE
            relative = path.relative_to(workspace).as_posix()
            if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
                continue
            if path.is_file():
                candidates.append(path)
    except (OSError, PermissionError):
        return []
    return sorted(candidates)


def _scoped_manifest_candidates(workspace: Path, working_dir: str | None) -> list[Path]:
    if not working_dir:
        return []
    raw = Path(working_dir)
    if raw.is_absolute():
        raise PublishError("工作目录必须是 workspace 内的相对路径")
    scope = (workspace / raw).resolve()
    workspace_resolved = workspace.resolve()
    try:
        scope.relative_to(workspace_resolved)
    except ValueError as exc:
        raise PublishError("工作目录必须位于 workspace 内") from exc
    if not scope.exists():
        return []

    candidates: list[Path] = []
    current = scope if scope.is_dir() else scope.parent
    while True:
        manifest_path = current / MANIFEST_FILE
        if manifest_path.is_file():
            candidates.append(manifest_path)
            break
        if current == workspace_resolved:
            break
        current = current.parent
    return candidates


def load_manifest_with_source(
    workspace: Path,
    working_dir: str | None = None,
) -> tuple[AppManifest, Path]:
    candidates = _scoped_manifest_candidates(workspace, working_dir) or _manifest_candidates(workspace)
    if not candidates:
        raise PublishError(f"未找到发布清单：{MANIFEST_FILE}")
    if len(candidates) > 1:
        relative_paths = ", ".join(path.relative_to(workspace).as_posix() for path in candidates[:5])
        raise PublishError(f"找到多个发布清单，请只保留一个：{relative_paths}")

    path = candidates[0]
    if not path.is_file():
        raise PublishError(f"未找到发布清单：{MANIFEST_FILE}")
    try:
        loaded = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    except yaml.YAMLError as exc:
        raise PublishError(f"发布清单格式错误：{exc}") from exc
    if not isinstance(loaded, dict):
        raise PublishError("发布清单必须是 YAML 对象")

    name = _as_non_empty_str(loaded, "name", "name")
    start = _as_non_empty_str(loaded, "start", "start")
    port_value = loaded.get("port")
    if not isinstance(port_value, int) or isinstance(port_value, bool) or port_value <= 0:
        raise PublishError("清单缺少必填字段：port")
    icon = loaded.get("icon", DEFAULT_ICON)
    if not isinstance(icon, str) or not icon.strip():
        icon = DEFAULT_ICON
    open_in = loaded.get("open_in", "newTab")
    if open_in not in {"newTab", "sameTab", "window"}:
        raise PublishError("清单字段 open_in 必须是 newTab、sameTab 或 window")
    version_value = loaded.get("version", 1)
    if not isinstance(version_value, int) or isinstance(version_value, bool):
        raise PublishError("清单字段 version 必须是整数")
    if version_value not in SUPPORTED_MANIFEST_VERSIONS:
        raise PublishError(f"不支持的清单版本：{version_value}（支持：{sorted(SUPPORTED_MANIFEST_VERSIONS)}）")
    volumes = _as_str_tuple(loaded, "volumes")
    for vol in volumes:
        if vol.startswith("/"):
            raise PublishError(f"volumes 必须是相对路径：{vol}")
        normalized = _normalize_volume_path(vol)
        if not normalized or normalized == "." or ".." in normalized.split("/"):
            raise PublishError(f"volumes 路径无效：{vol}")
    return AppManifest(
        name=name,
        start=start,
        port=port_value,
        icon=icon.strip(),
        open_in=open_in,
        include=_as_str_tuple(loaded, "include"),
        exclude=_as_str_tuple(loaded, "exclude"),
        version=version_value,
        volumes=volumes,
    ), path.parent


def load_manifest(workspace: Path) -> AppManifest:
    manifest, _source = load_manifest_with_source(workspace)
    return manifest


def _matches_any(relative: str, patterns: tuple[str, ...]) -> bool:
    return any(fnmatch.fnmatch(relative, pattern) for pattern in patterns)


def _bind_directory_reachable(root: Path, path: Path) -> bool:
    """判断 ``path``（字面路径，不能先 ``resolve()``）自己是不是一个会被
    ``_iter_archive_entries`` 跳过的目录符号链接——node_modules 之外的目录
    符号链接维持原来 ``rglob`` 的行为不跟进。不是符号链接、或者是 node_modules
    下的目录符号链接、或者是文件符号链接（archiver 对文件符号链接总是跟进，
    不受这条规则限制），都算"可达"。"""
    if not path.is_symlink():
        return True
    try:
        resolved = path.resolve()
    except OSError:
        return False
    if not resolved.is_dir():
        return True
    try:
        under_node_modules = "node_modules" in path.relative_to(root).parts
    except ValueError:
        under_node_modules = False
    return under_node_modules


def _path_reachable_in_archive(root: Path, base: Path, relative: str) -> bool:
    """从 ``base``（字面路径，不能先 ``resolve()``——resolve 会把沿途的符号链接
    直接抹掉，等于抹掉了这个函数唯一要检查的东西）按 ``relative`` 里的字面
    ``..``/子目录名逐段导航，跟 ``_iter_archive_entries`` 的目录符号链接过滤
    规则保持一致地判断沿途会不会撞上一个"会被跳过"的目录符号链接（见
    ``_bind_directory_reachable``）。

    Codex review 指出的真实问题：``build_context``（或它的上级目录 ``deploy/``）
    本身是指向项目内部另一个目录的符号链接时，containment/存在性校验单看
    ``resolve()`` 之后的真实路径会通过，但打包时这段符号链接被跳过，归档里
    根本没有这个目录，远程 build 会失败。

    只处理"通过普通目录发现的符号链接"这一种情况；``..`` 是纯逻辑上退一级
    （不去 stat 文件系统，也不需要——docker compose 对相对路径就是这样逐段
    解释的），不当作一次符号链接检查。

    ``base`` 自己也必须先查一遍：``relative`` 以 ``..`` 开头时（``build_context``
    的默认值就是 ``..``）会立刻从 ``base`` 往上退，如果只检查"新压进栈"的
    前进节点、不检查 ``base`` 自己，``deploy/`` 整个是符号链接这种情况会被
    完全跳过检查（第一步就是退一级，永远不会走到"压新节点"这个分支）。

    栈必须用 ``root`` 到 ``base`` 的完整路径链路初始化，不能只放 ``base``
    自己一个元素：``relative`` 以 ``..`` 开头时（``build_context`` 的默认值
    就是 ``..``）要真的退到 ``base.parent``，栈里只有 ``base`` 一个元素时
    "不能弹出唯一元素"这条保护会把这次 ``..`` 直接吞掉，导致后续路径在
    ``base`` 原地拼接、而不是退到真正的上级目录，得到一个不存在的错误路径
    （"可达"的假阳性），真正应该被查到的符号链接反而漏检了（Codex review
    指出的真实问题）。"""
    if not _bind_directory_reachable(root, base):
        return False
    stack: list[Path] = [root]
    for part in base.relative_to(root).parts:
        stack.append(stack[-1] / part)
    for part in Path(relative).parts:
        if part in (".", ""):
            continue
        if part == "..":
            if len(stack) > 1:
                stack.pop()
            continue
        current = stack[-1] / part
        if not _bind_directory_reachable(root, current):
            return False
        if current.is_symlink():
            current = current.resolve()
        stack.append(current)
    return True


def _should_copy(relative: str, manifest: AppManifest) -> bool:
    if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
        return False
    if manifest.exclude and _matches_any(relative, manifest.exclude):
        return False
    return not manifest.include or _matches_any(relative, manifest.include)


def _could_contain_included_file(relative: str, manifest: AppManifest) -> bool:
    prefix = f"{relative.rstrip('/')}/"
    return any(pattern.startswith(prefix) for pattern in manifest.include)


def _new_release_version() -> str:
    return f"{time.time_ns()}-{uuid.uuid4().hex[:8]}"


def _safe_app_key(app_name: str) -> str:
    safe = _OS_APP_SAFE_RE.sub("-", app_name.lower()).strip("-") or "app"
    suffix = hashlib.sha1(app_name.encode("utf-8")).hexdigest()[:6]
    return f"{safe[:50]}-{suffix}"


def _write_under_dir_no_symlink_race(root: Path, relative: str, data: bytes) -> None:
    """把 ``data`` 写到 ``root`` 下 ``relative`` 指的路径，全程用 dir_fd + O_NOFOLLOW
    逐级打开，不留"先 resolve() 检查、再 mkdir/write_bytes 落盘"这中间的窗口——
    项目源目录里的内容是不可信输入（项目代码自己可写),两步之间可能被换成指向
    root 之外的符号链接,把这份归档副本写到宿主机任意可写路径（Codex review 指出
    的租户/主机文件系统越界问题；早前只在写之前 resolve() 校验一次仍是 TOCTOU，
    检查和真正落盘中间隔着两次独立的线程调度）。目录/文件缺失就地创建，每一级
    都是"created-or-open-with-O_NOFOLLOW"，中途任何一级被换成符号链接都会在
    open() 时因 ELOOP 报错，不会跟过去。"""
    parts = relative.split("/")
    dir_fd = os.open(str(root), os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in parts[:-1]:
            try:
                os.mkdir(part, dir_fd=dir_fd)
            except FileExistsError:
                pass
            next_fd = os.open(part, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
            os.close(dir_fd)
            dir_fd = next_fd
        fd = os.open(
            parts[-1],
            os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW,
            0o644,
            dir_fd=dir_fd,
        )
        with os.fdopen(fd, "wb") as f:
            f.write(data)
    finally:
        os.close(dir_fd)


def snapshot_workspace(source: Path, release_root: Path, session_id: str, manifest: AppManifest) -> Path:
    if not source.is_dir():
        raise PublishError("会话工作区不存在，无法发布")
    session_release_root = release_root / session_id / _safe_app_key(manifest.name)
    version = _new_release_version()
    target = session_release_root / version
    tmp_target = session_release_root / f".{version}.tmp"
    if tmp_target.exists():
        shutil.rmtree(tmp_target)
    tmp_target.mkdir(parents=True, exist_ok=True)

    def ignore(directory: str, names: list[str]) -> set[str]:
        base = Path(directory).relative_to(source)
        ignored: set[str] = set()
        for name in names:
            relative = (base / name).as_posix() if base.as_posix() != "." else name
            path = source / relative
            if _matches_any(relative, FORCED_EXCLUDE_PATTERNS):
                ignored.add(name)
                continue
            if path.is_dir() and manifest.include and _could_contain_included_file(relative, manifest):
                continue
            if not _should_copy(relative, manifest):
                ignored.add(name)
        return ignored

    try:
        shutil.copytree(source, tmp_target, dirs_exist_ok=True, ignore=ignore, symlinks=True)
    except Exception:
        shutil.rmtree(tmp_target, ignore_errors=True)
        raise

    if target.exists():
        shutil.rmtree(target)
    tmp_target.replace(target)
    return target


def _port_from_service_url(service_url: str) -> int | None:
    """反解 ``service_url`` 里的宿主端口，解析不出来返回 ``None``。

    只用来判断"已登记的地址跟本次部署是不是同一个落点"，所以主机名不参与
    比较——反代本来也只认端口（``session_port_proxy`` 固定连 ``_PROXY_HOST``），
    同一个端口换个主机名写法仍是同一个落点，不该被当成换了部署。"""
    try:
        return urlsplit(service_url).port
    except ValueError:
        return None


def _service_url_for(scheme: str, port: int) -> str:
    """把 scheme + 宿主端口拼成完整 service_url（固定根路径 ``/``——探活路径
    和应用 UI 入口路径没有可靠信号能区分，不猜）。host 部分优先用"平台服务
    浏览器公开地址"（``public_service_url("agent")``，配置来源是
    ``/etc/blade/endpoints.json`` 或对应环境变量，跟 ``public_url``——域名
    模式，走完全独立的 ``app_domain`` 配置——不是一回事）；没配置就退到
    loopback。``port`` 直接来自 ``DeployComposeParams.host_port``——参数化
    流程是唯一支持的上线路径，不需要再读盘解析 compose 文件拿端口。

    这里之前有一套按部署拓扑分级的兜底（配置缺失时退到本机局域网出口 IP、
    再退到 127.0.0.1、多实例部署下另外判断），四轮 review 依次证明每一级
    在某种真实拓扑下都会给出一个连不通的地址：局域网探测在容器桥接网络下
    拿到的是容器自己的桥接 IP，不是宿主机地址；而"是不是在容器桥接网络
    里"这件事本身就没有办法从进程内部可靠判断——不存在一个网络自省能同时
    正确覆盖裸机、host 网络模式容器、桥接网络容器、多实例部署这几种
    部署形态。那次的结论是"不猜"，代价是没配公开端点时返回 ``None``。

    但那个结论把两件事混成了一件：**猜一个对外可达的展示主机**（确实不可
    靠，继续不猜）和**给平台自己的反代一个连接目标**（根本不用猜）。
    ``/app-proxy/{label}`` 只从 service_url 反解端口，固定连
    ``session_port_proxy._PROXY_HOST``（默认 127.0.0.1），主机名从头到尾
    不参与连接；而端口在这一刻是已知的确定值。返回 ``None`` 等于把已经握
    在手里的端口一起丢掉，让一个纯展示用途的配置缺失升级成"应用发布成功
    但域名打不开"——meta.yaml 少了 service_url，blade-os 落 NULL，回写到
    analytics 表就是 running 但地址为空，域名访问一路 502（issue #2489）。

    所以主机名算不出来时退到 loopback：反代拿到的端口是对的，
    ``_sandbox_verify_url()`` 会把它换算成 ``host.docker.internal`` 给沙盒
    自检，前端 ``resolveMarketServiceUrl()`` 会把回环换成浏览器 hostname，
    域名模式下 ``public_url``/``external_url`` 本来就优先级更高、用户根本
    看不到它。每一个消费方都有正确的处理，没有一个会因为拿到 loopback 而
    给出错误结果——这跟当年猜局域网 IP 是两种不同性质的选择。"""
    agent_url = public_service_url("agent")
    host = urlsplit(agent_url).hostname if agent_url else None
    if not host:
        return f"{scheme}://127.0.0.1:{port}/"
    if ":" in host:
        host = f"[{host}]"
    return f"{scheme}://{host}:{port}/"


def _apply_identity_fields(
    data: dict[str, Any],
    managed_service_name: str,
    *,
    public_url: str | None,
    service_url: str | None,
) -> str:
    """把身份/地址字段套进 ``_render_meta_dict`` 生成的 meta 字典再序列化。

    ``managed_service_name``：这样打包出来的这份归档——不管是脚本自动上传的，还是
    用户后来把这份 zip 下载下来又手动传去 blade-os 一次——都带着同一个身份标识，
    blade-os 能把两次上传识别成同一条服务记录（幂等：运行中就不重复部署，error
    就重新上线），不会变成两份独立部署，也不需要用户记住任何内部 ID。

    ``public_url``：域名模式下 blade-agent 这边已经算好的对外访问地址
    （``app_publish.py`` 的 ``_published_external_url()``，形如
    ``https://<短名>-<short_id>.apps.bladeai.com.cn``）。这里在打包这一刻把它
    一起写进 meta.yaml，blade-os 的 ``compose_driver.bring_up()`` 跟读
    ``service_url`` 一样读这个字段落库——blade-os 自己没有 short_id 这个概念，
    算不出这个地址，只能靠 blade-agent（唯一知道 short_id 的一方）算好了带过去，
    不然 blade-os 自己的服务管理页面只能拿 service_url 硬替换主机名，拼出裸端口
    地址（见 blade-os issue #181）。

    ``public_url``/``service_url`` 一律以 blade-agent 这里算出来的值为准，
    调用方传进来的 ``data`` 里即使已经有同名字段也一律覆盖——两者都是
    应用市场/服务管理展示地址（``public_url`` 优先级更高，``resolveServiceUrl()``
    非空即用；``public_url`` 为空时展示 ``service_url``），如果原样保留调用方
    传入的值，等于用平台自己的信任标签给任意外部内容背书（SEC-006）。算出了值
    就强制覆盖；算不出来就把 ``data`` 里可能已有的值删掉，不能原样透传给
    blade-os——半个能算、半个信提交值等于没堵。
    """
    data = dict(data)
    data["managed_service_name"] = managed_service_name
    if public_url:
        data["public_url"] = public_url
    else:
        data.pop("public_url", None)
    if service_url:
        data["service_url"] = service_url
    else:
        data.pop("service_url", None)
    return yaml.safe_dump(data, allow_unicode=True, sort_keys=False)


_MAX_ARCHIVE_DEPTH = 200

_REVIEW_SUMMARY_CLAIM_STALE_SECONDS = 300.0

_BLADE_OS_TRANSIENT_STATUSES = frozenset({"pending", "building", "starting", "restarting"})


def _service_url_update_kwargs(
    *, status: str, service_url: str
) -> dict[str, str | None]:
    """从 Blade OS 汇报的 (status, service_url) 算出传给 ``update_deployment_state``
    的 ``service_url`` kwarg——每个从 Blade OS 拉取最新状态、往 analytics 表回写的
    入口都要走这一个函数，不能各写一份（Codex review 指出的真实问题：修完
    ``list_apps`` 这一条后，``get_published_app_for_proxy``/``get_blade_os_deploy``
    两个入口还在各自直接写 ``service_url or None``，同样的"pending 时误清旧地址"
    在这两条入口原样复现，公网代理域名在构建期间打开或轮询状态都会先 404/502
    一阵）。

    地址非空——直接用这个新值。地址为空、状态还在 ``_BLADE_OS_TRANSIENT_STATUSES``
    里——部署还在异步进行中，不是"确认没有地址"，不传这个参数，保持原值不动。
    地址为空、状态已经是确认终态（running-但-url-空是异常、或者 exited/error 这类）
    ——是真的没有可用地址了，显式传 None 清空，不然短链代理会继续转发到已经
    回收/重新分配的旧端口。"""
    if service_url:
        return {"service_url": service_url}
    if status.strip().lower() in _BLADE_OS_TRANSIENT_STATUSES:
        return {}
    return {"service_url": None}


# 只有这三个指令支持 heredoc（https://docs.docker.com/reference/dockerfile/#here-documents）。
_HEREDOC_CAPABLE_INSTRUCTIONS = {"RUN", "COPY", "ADD"}


def _unquoted_positions(text: str) -> set[int]:
    """标出字符串里每个字符是否处于 shell 单/双引号之外、且不在 shell 注释里——
    双引号里的反斜杠转义（``\\"``）按 shell 规则跳过被转义的引号本身，不当成
    结束引号；不在引号内、以空白开头（或就是字符串开头）的一个 ``#`` 开始
    shell 注释，注释一直延续到这一行结束，之后的字符都不算"真代码"。用来
    区分"确实是 heredoc 开启符的 ``<<``"和以下两种只是碰巧出现 ``<<`` 的情况：
    - 字符串字面量里的数据，比如 ``RUN echo "<<NEVER"``；
    - shell 注释里的文本，比如 ``RUN echo ok # <<NEVER``——Codex review
      指出的真实 bug：之前的引号追踪没有识别注释，注释里的 `<<` 照样被
      当成开启符，推导出一个永远不会出现的终止符，导致后面每一行（包括
      真正需要被拒绝的 FROM）被当成"heredoc 正文"整段清空。
    """
    positions: set[int] = set()
    in_single = False
    in_double = False
    i = 0
    n = len(text)
    while i < n:
        ch = text[i]
        if in_single:
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                i += 2
                continue
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == "#" and (i == 0 or text[i - 1].isspace()):
            break
        positions.add(i)
        if ch == "'":
            in_single = True
        elif ch == '"':
            in_double = True
        i += 1
    return positions


def _dockerfile_heredoc_terminators(instruction_line: str) -> list[tuple[str, bool]]:
    """按声明顺序取出一条指令里全部 heredoc 终止符，以及每个终止符是否允许
    终止行带前导 tab（对应 ``<<-`` 的这个 ``-``；普通 ``<<DELIM`` 要求终止行
    跟终止符完全一致，缩进的同名行只是正文内容，不是终止符）。终止符本身
    可以带引号、可以包含字母数字下划线之外的标点，但不带引号时不能跨过
    shell 的重定向/管道等操作符（比如 ``RUN cat <<EOF>/tmp/out`` 的终止符是
    ``EOF`` 不是 ``EOF>/tmp/out``）。一条指令可以同时打开多个 heredoc（比如
    ``RUN <<ONE cat >/one && <<TWO cat >/two``），正文按声明顺序依次出现。

    只认"真正处于 shell 引号之外"的 ``<<``——Codex review 指出的真实 bug：
    exec 形式（`` RUN ["echo", "<<NEVER"] ``）之外，shell 形式里恰好出现的
    带引号字面量（``RUN echo "<<NEVER"``）同样不是 heredoc 开启符，之前只
    排除了 exec 形式，这种 shell 形式的字符串字面量还是会被误判成开启符，
    推导出一个永远不会出现的终止符，导致后面每一行（包括真正需要被拒绝的
    FROM）被当成"heredoc 正文"整段清空。
    """
    unquoted = _unquoted_positions(instruction_line)
    terminators = []
    for match in re.finditer(
        r"<<(-)?\s*(?:\"([^\"]+)\"|'([^']+)'|([^\s<>|&;]+))", instruction_line
    ):
        if match.start() not in unquoted:
            continue
        dash, quoted_double, quoted_single, bare = match.groups()
        terminators.append((quoted_double or quoted_single or bare, bool(dash)))
    return terminators


def _dockerfile_heredoc_ranges(text: str) -> list[tuple[int, int]]:
    """找出 Dockerfile 里每一段 heredoc 正文覆盖的物理行范围（0-based，左闭
    右开，含终止符那一行）。

    用 ``dockerfile-parse`` 自己解析出的指令边界（``structure`` 的
    ``startline``/``endline``/``value``）来定位 RUN/COPY/ADD 的开启行——这一遍
    解析虽然会因为这个库不认识 heredoc 而把正文里的内容也解析成（错误的）
    独立指令，但不影响这里：只用得上 RUN/COPY/ADD 各自的边界和 value，跟
    紧接着解析出什么完全无关，续行拼接/`# escape=` 转义符这些交给库处理，
    不用自己重新实现一遍。

    三处真实 bug（Codex review 指出）：
    - exec 形式（JSON 数组，比如 ``RUN ["echo", "<<NEVER"]``）不支持
      heredoc，字符串字面量里的 ``<<`` 只是数据，不是开启符——之前不区分
      shell 形式和 exec 形式，会把这种字面量误判成开启符，导致后面每一行
      （包括真正需要被拒绝的 FROM）被当成"heredoc 正文"整段清空。shell
      形式里带引号的字面量（``RUN echo "<<NEVER"``）是同一类问题，交给
      ``_dockerfile_heredoc_terminators`` 内部的引号感知处理。
    - 开启符所在的物理行如果本身用了续行（比如 ``RUN cat >out \\`` 换行后
      接 ``<<EOF``），之前只检查单个物理行的第一个 token，检测不到这种
      跨行的开启符，heredoc 正文会被原样喂给 dockerfile-parse 当成真实
      指令解析。这里直接用 dockerfile-parse 已经拼好的 value 判断，两个
      问题一起解决。
    - 一个 heredoc 的正文里恰好有一行长得像另一个 heredoc 开启符（比如外层
      ``COPY <<EOF /file`` 的正文里有一行 ``RUN <<NEVER``），dockerfile-parse
      不认识外层 heredoc，会把这一行解析成一条独立的（虚假）RUN 指令。这条
      虚假指令的"终止符"``NEVER`` 永远不会作为独立一行出现（它只是外层正文
      的一部分），会一直扫到文件末尾，把外层终止符之后真正的指令（包括真正
      需要被拒绝的 FROM）也当成正文误删。用 ``covered_until`` 跳过已经落在
      前一个 heredoc 范围内的虚假指令，不让它们再产生新的范围。
    """
    dfp = DockerfileParser(fileobj=io.StringIO(text))
    raw_lines = text.splitlines()
    ranges: list[tuple[int, int]] = []
    covered_until = 0
    for entry in dfp.structure:
        if entry["instruction"] not in _HEREDOC_CAPABLE_INSTRUCTIONS:
            continue
        if entry["startline"] < covered_until:
            continue  # 落在前一个 heredoc 正文范围内，是 dockerfile-parse
        value = entry["value"] or ""
        if value.lstrip().startswith("["):
            continue
        terminators = _dockerfile_heredoc_terminators(value)
        if not terminators:
            continue
        i = entry["endline"] + 1
        for delimiter, allow_tab_strip in terminators:
            start = i
            while i < len(raw_lines):
                candidate = raw_lines[i].lstrip("\t") if allow_tab_strip else raw_lines[i]
                if candidate == delimiter:
                    i += 1
                    break
                i += 1
            ranges.append((start, i))
            covered_until = max(covered_until, i)
    return ranges


def _strip_dockerfile_heredocs(text: str) -> str:
    """``dockerfile-parse`` 不理解 BuildKit 的 heredoc 语法
    （https://docs.docker.com/reference/dockerfile/#here-documents），会把
    正文里的每一行都当成独立的 Dockerfile 指令解析——正文里恰好有一行 FROM
    会被当成真的 stage 定义。喂给 ``dockerfile-parse`` 权威解析之前先把
    ``_dockerfile_heredoc_ranges`` 找到的 heredoc 正文替换成空行去掉（保留
    行号对齐，方便报错定位），只留下开启这个 heredoc 的那一行指令本身
    （比如 ``RUN --mount=...,from=<镜像> <<EOF`` 仍然要正常校验）——这也是
    这一整块校验从手写正则改成用这个库的原因：Dockerfile 的完整语法
    （续行、多种 parser directive、ARG 作用域规则……）远比看起来复杂，手写
    正则复刻这些规则连续多轮 review 都还在挖出新的边界情况，heredoc 是
    目前已知这个库唯一不支持、必须自己单独处理的部分。
    """
    raw_lines = text.splitlines()
    for start, end in _dockerfile_heredoc_ranges(text):
        for i in range(start, min(end, len(raw_lines))):
            raw_lines[i] = ""
    return "\n".join(raw_lines) + ("\n" if text.endswith("\n") else "")


def _dockerfile_syntax_frontend(text: str) -> str | None:
    """取出 ``# syntax=`` parser directive 声明的自定义 Dockerfile frontend
    镜像——BuildKit 在处理文件其余部分之前就会先拉取它，是跟
    FROM/COPY/ADD/RUN --mount 完全独立的另一条外部镜像拉取路径。
    ``dockerfile-parse`` 只识别这个 directive 的"存在"（用来判断后面还能不能
    出现 ``# escape=``），不对外暴露它的值，这里单独扫一遍。parser directive
    只能出现在文件最前面、连续出现，任何一行不是已识别的 directive（哪怕只是
    空行或一句普通注释）就立刻停止识别，不管后面隔多远又出现一行形似
    directive 的注释都不算数。
    """
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if re.match(r"^#\s*escape\s*=\s*(\\|`)\s*$", line, re.IGNORECASE):
            continue
        syntax_match = re.match(r"^#\s*syntax\s*=\s*(\S+)\s*$", line, re.IGNORECASE)
        if syntax_match:
            return syntax_match.group(1)
        break
    return None


def _dockerfile_stage_alias(from_instruction_value: str) -> str | None:
    """从 ``dockerfile-parse`` 给的 FROM 指令原始 value（未做 ARG 替换，可能
    带 ``--platform=`` 前缀）里取出 ``AS <name>`` 声明的 stage 别名。"""
    match = re.search(r"\bAS\s+(\S+)\s*$", from_instruction_value, re.IGNORECASE)
    return match.group(1) if match else None


def _substitute_dockerfile_args(value: str, arg_defaults: dict[str, str]) -> str:
    """把 ``${NAME}``/``$NAME`` 替换成 ``ARG NAME=value`` 声明的默认值，
    替换不到的原样保留（比如引用了没有默认值、只能靠 ``--build-arg`` 传入
    的 ARG）。只给 ``COPY``/``ADD``/``RUN`` 用——``dockerfile-parse`` 已经
    对 ``FROM`` 自己的 ARG 替换按 Docker 的作用域规则处理好了（见
    ``DockerfileParser.parent_images``），不需要在这里重复实现。
    """
    return re.sub(
        r"\$\{(\w+)\}|\$(\w+)",
        lambda m: arg_defaults.get(m.group(1) or m.group(2), m.group(0)),
        value,
    )


def _check_external_image_source(
    reject: Any,
    lineno: int,
    directive: str,
    raw_source: str,
    arg_defaults: dict[str, str],
    stage_names: set[str],
    sandbox_image: str,
) -> None:
    """``COPY --from=``/``ADD --from=``/``RUN --mount=...,from=`` 共用的外部
    镜像来源校验：引用同一个 Dockerfile 里已定义的 stage（按名字，不区分
    大小写；或者按 0 起始的数字下标）不算外部镜像，其余必须精确等于沙盒
    镜像。"""
    source = _substitute_dockerfile_args(raw_source, arg_defaults)
    if source.isdigit() or source.lower() in stage_names:
        return
    if source != sandbox_image:
        reject(lineno, f"{directive}={source}")


def _validate_dockerfile_base_image(dockerfile_path: Path) -> None:
    """Dockerfile 里每一个真正会让 Blade OS 联网拉取的镜像来源——``FROM`` 的
    基础镜像、``# syntax=`` 声明的 frontend 镜像、``COPY``/``ADD`` 的
    ``--from=``，以及 ``RUN --mount=...,from=`` 的外部镜像来源（引用同一个
    Dockerfile 里已定义的 stage 除外）——都必须精确等于当前会话沙盒同一个
    镜像（``/api/deploy-to-os/sandbox-image`` 返回的那个值）。

    真实复现过：LLM 偶尔跑偏，写出 ``FROM registry.cn-hangzhou.aliyuncs.com/
    library/nginx:alpine`` 这类需要联网拉取的第三方镜像，离线部署环境的宿主机
    上根本没有缓存，build 到这一步才失败。这台宿主机上确定缓存了的镜像只有
    当前沙盒自己这一个（`docker ps` 能看到跑会话用的就是它），不支持任何
    "看起来更小/更标准"的第二个镜像——deploy SKILL.md 原先"用户明确要求用
    官方精简镜像可以例外"那条口子已经去掉：服务端没有信号能分辨"模型自己
    选的"和"用户真这么要求的"，只能整体拒绝。sandbox_image 是按部署环境各自
    配置的（`SANDBOX_IMAGE` 环境变量），不能写成任何写死的字符串比较。

    用 ``dockerfile-parse`` 解析而不是手写正则复刻续行/heredoc/ARG 替换与
    作用域/parser directive 这些 Dockerfile 语法规则——这条校验最早是手写
    正则实现的，连续多轮 review 挖出一长串真实的语法边界 bug（`FROM node
    AS node` 这种别名跟镜像名撞车、`--platform=` 前缀、tab 分隔、heredoc
    正文误判、ARG 全局/stage 作用域……），意见数远超本仓库"超过 20 条就该
    停下来重新审视架构"的阈值，改用这个库把这些真正复杂的部分交给经过
    充分测试的实现处理，自己只保留库不支持的 heredoc 剥离和 `--from=`/
    `--mount=from=` 这两个库本身也没有的语义。
    """
    text = dockerfile_path.read_text(encoding="utf-8", errors="replace")
    sandbox_image = EngineConfig().sandbox_image

    def reject(lineno: int, directive: str) -> None:
        raise PublishError(
            f"Dockerfile 第 {lineno} 行 `{directive}` 不是允许的基础镜像。"
            f"当前只允许引用这个 Dockerfile 里已经定义好的 stage，或者 "
            f"`{sandbox_image}`（跟 `blade app deploy sandbox-image` 返回的"
            "一致）——不支持任何第二个镜像，离线部署环境的宿主机上缓存的只有"
            "这一个，改成这个值后重新部署。"
        )

    syntax_frontend = _dockerfile_syntax_frontend(text)
    if syntax_frontend and syntax_frontend != sandbox_image:
        reject(1, f"# syntax={syntax_frontend}")

    dfp = DockerfileParser(fileobj=io.StringIO(_strip_dockerfile_heredocs(text)))
    parent_images = dfp.parent_images
    from_index = 0
    stage_names: set[str] = set()
    arg_defaults: dict[str, str] = {}
    found_from = False

    for entry in dfp.structure:
        instruction = entry["instruction"]
        lineno = entry["startline"] + 1
        value = entry["value"] or ""
        if instruction == "ONBUILD":
            # `ONBUILD COPY --from=<镜像> ...`/`ONBUILD RUN --mount=...,
            # from=<镜像> ...`：这条触发器注册在当前 stage 的镜像里，等后面
            # 某个 FROM 引用这个 stage 时才会真正执行——跟直接写在这个
            # Dockerfile 里的 COPY/RUN 没有本质区别，同样可能是外部镜像
            # 来源，之前完全没有拆开 ONBUILD 看内层指令，直接漏判。
            inner = value.split(None, 1)
            instruction = inner[0].upper() if inner else ""
            value = inner[1] if len(inner) > 1 else ""
        if instruction == "ARG":
            # `ARG NAME=value` 声明的默认值——给 COPY/ADD/RUN 用；FROM 自己
            # 的 ARG 替换与作用域已经由 dockerfile-parse 处理（见上面
            # parent_images 的说明），不在这里重复。
            arg_match = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)(?:=(\S*))?$", value)
            if arg_match and arg_match.group(2) is not None:
                arg_value = arg_match.group(2)
                if (
                    len(arg_value) >= 2
                    and arg_value[0] == arg_value[-1]
                    and arg_value[0] in "\"'"
                ):
                    arg_value = arg_value[1:-1]
                arg_defaults[arg_match.group(1)] = arg_value
            continue
        if instruction in ("COPY", "ADD"):
            from_match = re.search(r"--from=(\S+)", value)
            if from_match:
                _check_external_image_source(
                    reject, lineno, f"{instruction} --from",
                    from_match.group(1), arg_defaults, stage_names, sandbox_image,
                )
            continue
        if instruction == "RUN":
            for mount_spec in re.findall(r"--mount=(\S+)", value):
                from_match = re.search(r"(?:^|,)from=([^,]+)", mount_spec)
                if from_match:
                    _check_external_image_source(
                        reject, lineno, "RUN --mount=...,from",
                        from_match.group(1), arg_defaults, stage_names, sandbox_image,
                    )
            continue
        if instruction != "FROM":
            continue
        found_from = True
        # parent_images 跟 dfp.structure 里的 FROM 指令按出现顺序一一对应，
        # 已经处理好 ARG 替换（按 Docker 的作用域规则：只认第一个 FROM 之前
        # 声明的全局默认值）、--platform= 前缀剥离、AS 别名后缀剥离，只剩
        # 镜像本身——不需要在这里重新实现这些规则。
        image = parent_images[from_index]
        from_index += 1
        alias = _dockerfile_stage_alias(value)
        if image.lower() not in stage_names:
            if image != sandbox_image:
                reject(lineno, f"FROM {value}")
        if alias:
            stage_names.add(alias.lower())
    if not found_from:
        raise PublishError(f"Dockerfile 里没有找到 FROM 指令：{dockerfile_path.name}")


def _build_blade_os_archive(
    source_dir: Path,
    *,
    managed_service_name: str,
    compose_params: DeployComposeParams,
    public_url: str | None = None,
    service_url: str | None = None,
) -> bytes:
    """把 ``deploy/`` + 项目源码打成 zip 交给 blade-os。

    ``compose_params`` 是必填参数，不是可选项：唯一支持的上线路径是 blade-cli
    参数化注入，项目源目录里即使还留着 ``deploy/docker-compose.yaml``/
    ``deploy/meta.yaml``（比如手改过、或者从更早的手写 compose 流程升级过来），
    这里也一律不采信，统一改成用 ``_render_compose_yaml``/``_render_meta_dict``
    现生成的内容替换掉——磁盘上到底有没有这两个文件，不应该影响生成结果。
    ``deploy/Dockerfile`` 不受影响，开发者/智能体照样自己写，这里只接管
    compose/meta 这两份纯配置文件。

    手写 compose（连带它需要的字段白名单校验、多容器场景）曾经是一条可选的
    旧流程，已经彻底去掉——不是"默认走参数化、手写兜底"，是手写这条路径本身
    不再存在。理由：这条路径打包时磁盘上有什么就原样上传，字段安全性完全靠
    单独维护一份白名单挡，白名单本身还需要跟 Blade OS 下游校验的真实行为
    保持同步（历史上已经对不上一次：container_name 曾经被判定为允许字段，
    Blade OS 实际拒绝）——多维护一条路径、一份白名单，换来的只是一个现在
    也不再需要的多容器场景，不值得。真要支持多容器时应该扩展
    ``DeployComposeParams`` 本身（比如支持多个 service 各自的 port 对），
    而不是重新开一条不受结构化校验保护的手写通道。

    顶层包一层 wrapper 目录——blade-os 的 ``_unzip()`` 靠"唯一顶层目录"识别并剥掉
    打包时的包裹层，不包这一层的话 ``deploy/meta.yaml`` 会被误判成顶层内容而剥漏。
    复用发布用的 ``FORCED_EXCLUDE_PATTERNS``：不需要 .git、__pycache__、日志、
    HOME 缓存这些跟部署无关的东西；另外排掉 ``.venv`` 这类沙盒本地依赖目录
    (``BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS``，理由见该常量注释)。
    ``deploy/meta.yaml`` 单独处理，注入身份标识。

    zip 归档 + blade-os 落盘（``_materialize()`` 逐条 ``write_bytes``）都是"路径 -> 文件
    内容"的扁平映射，不认识符号链接。pnpm 默认用符号链接组织 ``node_modules``（把每个
    包指到 ``.pnpm/<pkg>@<ver>/...`` 内部版本化目录，包自己的依赖又以"同级符号链接"
    形式嵌在它自己那份 ``.pnpm`` 目录里，靠 Node 逐级向上找 ``node_modules`` 的解析
    规则生效），这类结构没法只靠展开符号链接简单摊平——展开后包各自的依赖会散落在
    跟原来完全不同的目录层级，Node 反而找不到（实测验证过，直接展开会导致
    ``require()`` 报 ``Cannot find module``）。真正的修复在 ``deploy.sh``：打包前
    先把 pnpm 的 ``node-linker`` 切到 ``hoisted`` 模式、离线重装一遍，把 node_modules
    转成没有符号链接的扁平布局（跟本来就没有符号链接的 npm/yarn 布局等价）。

    但 ``hoisted`` 模式只摊平**外部 registry 依赖**的 ``.pnpm`` 内部版本化目录；pnpm
    workspace（``workspace:*`` 协议）里包互相之间的链接，不管什么 node-linker 模式，
    永远是指向 monorepo 里另一个真实包目录的符号链接（这是 workspace 本身的机制，不是
    ``.pnpm`` 内部版本化目录那类可以摊平的东西）——本地实测过：即便跑完 hoisted 重装，
    ``packages/server/node_modules/@app/shared`` 还是指向 ``packages/shared`` 的
    目录符号链接。``_iter_archive_entries()`` 跟进这类 ``node_modules`` 下指向目录的
    符号链接，把目标目录的真实内容当成"就在这个位置"打进归档，等价于打包前手动把
    符号链接换成一份真实拷贝；跟进不到（目标不存在）才真正报错——只有这种情况说明前置
    的 hoist 步骤没生效、或者项目根本不是用 pnpm 装的依赖，不该打出一份看似成功、实际
    会在新容器里 ``require()`` 炸掉的归档。
    """
    meta_relative = "deploy/meta.yaml"
    compose_relative = "deploy/docker-compose.yaml"
    buf = io.BytesIO()
    root = source_dir.resolve()
    # 参数化流程默认指向 deploy/Dockerfile，但走"项目源目录里压根没有
    # deploy/ 目录"这条新支持的路子时（比如 Dockerfile 直接放在项目根目录），
    # 默认值就对不上了——生成的 compose 文件会引用一个归档里根本不存在的
    # 路径，上传能成功，但 blade-os 真正 build 镜像时才会失败，报错离问题
    # 根源太远。这里在打包这一步就校验、早失败，跟 deploy_dir 存在性检查
    # 是同一类"提前给出可操作错误"的原则。
    #
    # dockerfile 是相对 build_context 解析的（docker compose 的 build.dockerfile
    # 语义如此），不是相对项目根目录；build_context 本身又是相对生成的
    # compose 文件所在目录（固定是 deploy/）解析的——跟 blade-cli 侧
    # solution.go 的部署预检用的是同一套解析顺序，两边算出来的路径不能对不上。
    compose_dir = (root / "deploy").resolve()
    context_dir = (compose_dir / compose_params.build_context).resolve()
    try:
        context_relative = context_dir.relative_to(root).as_posix()
    except ValueError as exc:
        raise PublishError(f"build_context 必须在项目目录内：{compose_params.build_context}") from exc
    if not context_dir.is_dir():
        raise PublishError(f"build_context 不存在或不是目录：{compose_params.build_context}")
    if context_relative != "." and (
        _matches_any(context_relative, FORCED_EXCLUDE_PATTERNS)
        or _matches_any(context_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
    ):
        raise PublishError(
            f"build_context 路径命中了打包排除规则，不会被打进归档：{compose_params.build_context}",
        )
    if not _path_reachable_in_archive(root, root / "deploy", compose_params.build_context):
        raise PublishError(
            f"build_context 路径经过了一个不会被打包的目录符号链接：{compose_params.build_context}",
        )
    dockerfile_path = (context_dir / compose_params.dockerfile).resolve()
    try:
        dockerfile_path.relative_to(root)
    except ValueError as exc:
        raise PublishError(f"dockerfile 路径必须在项目目录内：{compose_params.dockerfile}") from exc
    if not dockerfile_path.is_file():
        raise PublishError(
            f"找不到 Dockerfile：{compose_params.dockerfile}"
            f"（相对 build_context {compose_params.build_context} 解析），"
            "请确认路径正确",
        )
    dockerfile_relative = dockerfile_path.relative_to(root).as_posix()
    if _matches_any(dockerfile_relative, FORCED_EXCLUDE_PATTERNS) or _matches_any(
        dockerfile_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
    ):
        raise PublishError(
            f"Dockerfile 路径命中了打包排除规则，不会被打进归档：{compose_params.dockerfile}",
        )
    if not _path_reachable_in_archive(root, context_dir, compose_params.dockerfile):
        raise PublishError(
            f"dockerfile 路径经过了一个不会被打包的目录符号链接：{compose_params.dockerfile}",
        )
    _validate_dockerfile_base_image(dockerfile_path)
    meta_written = False
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path, relative in _iter_archive_entries(root, "", root=root):
            if isinstance(path, bytes):
                if _matches_any(relative, FORCED_EXCLUDE_PATTERNS) or _matches_any(
                    relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
                ):
                    continue
                info = zipfile.ZipInfo(f"app/{relative}")
                info.external_attr = 0o755 << 16
                zf.writestr(info, path)
                continue
            real_relative = path.relative_to(root).as_posix()
            if (
                _matches_any(relative, FORCED_EXCLUDE_PATTERNS)
                or _matches_any(relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
                or _matches_any(real_relative, FORCED_EXCLUDE_PATTERNS)
                or _matches_any(real_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
            ):
                continue
            if relative == compose_relative:
                continue
            if relative == meta_relative:
                zf.writestr(
                    f"app/{relative}",
                    _apply_identity_fields(
                        _render_meta_dict(compose_params),
                        managed_service_name,
                        public_url=public_url,
                        service_url=service_url,
                    ),
                )
                meta_written = True
                continue
            zf.write(path, f"app/{relative}")
        zf.writestr(f"app/{compose_relative}", _render_compose_yaml(compose_params))
        if not meta_written:
            zf.writestr(
                f"app/{meta_relative}",
                _apply_identity_fields(
                    _render_meta_dict(compose_params),
                    managed_service_name,
                    public_url=public_url,
                    service_url=service_url,
                ),
            )
    return buf.getvalue()


def _patch_archive_public_url(archive: bytes, public_url: str) -> bytes:
    """归档已经打好、通过完整校验之后，把算出来的 public_url 补进已有的
    ``app/deploy/meta.yaml``。

    不重新调 `_build_blade_os_archive` 整个目录树重扫一遍——public_url 只有算出
    short_id 之后（`ensure_app()`，会先落一条分析记录）才知道，但落这条记录必须晚于
    归档校验通过（见 `deploy_to_blade_os`：校验失败时不能已经提前落库，那样会留下
    一条指向从未真正上传成功的部署的孤儿记录）。这里只重写归档里已有的一个条目，
    不重新走排除名单/符号链接判定那一整套逻辑。

    无条件覆盖：不采信归档里可能已有的 public_url（正常情况下 `_meta_yaml_with_identity`
    在打包这一步已经把开发者源 meta.yaml 里写的同名字段清掉了，这里再覆盖一次是
    双保险，不依赖那一步的结果）。`public_url` 是应用市场展示优先级最高的字段，
    平台不能采信提交方自己写的值，一律以这里算出来的为准（SEC-006，理由同
    `_meta_yaml_with_identity`）。
    """
    src = zipfile.ZipFile(io.BytesIO(archive), "r")
    meta_entry = "app/deploy/meta.yaml"
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as dst:
        for info in src.infolist():
            data = src.read(info.filename)
            if info.filename == meta_entry:
                loaded = yaml.safe_load(data.decode("utf-8")) or {}
                if not isinstance(loaded, dict):
                    loaded = {}
                loaded["public_url"] = public_url
                data = yaml.safe_dump(loaded, allow_unicode=True, sort_keys=False).encode("utf-8")
            dst.writestr(info, data)
    return out.getvalue()


def _bin_shim(link_target: str) -> bytes:
    """给 ``node_modules/.bin/<工具>`` 这类符号链接生成的替身：一个转发调用的 shell
    脚本，不是原样抄目标文件的字节。

    npm/yarn 装依赖后，``.bin/vite`` 这类条目通常是指向 ``../vite/bin/vite.js`` 的
    符号链接；直接照搬字节内容打到 ``.bin/vite`` 这个位置(跟其他文件符号链接一样
    处理)会让被执行的脚本"自认为"自己就在 ``.bin/`` 目录下，而它内部经常用相对自己
    文件位置的 import/require 找同一个包下的其他文件(比如 vite 的 CLI 入口就是
    ``import('../dist/node/cli.js')``)——挪了位置这类相对引用就全部指向错误路径。
    实测复现过：真实 npm 装的 vite，把 ``.bin/vite`` 的符号链接换成同样字节内容的
    普通文件后直接执行，报 ``ERR_MODULE_NOT_FOUND``，因为它试图从
    ``node_modules/dist/node/cli.js``(基于 ``.bin/`` 算的相对路径)而不是
    ``node_modules/vite/dist/node/cli.js``(基于真实位置算的相对路径)加载。

    改成生成一个 shell shim，``exec`` 到目标文件的真实相对路径(直接用符号链接自己
    原本记录的相对路径字符串,不是解析后的绝对路径——shim 落在归档里跟符号链接
    完全同一个位置，同样的相对路径依然成立)，不强制指定用什么解释器去跑目标——
    第一版曾经写死 `exec node <目标>`，被 Codex review 指出：`.bin/` 下不是所有
    条目都是要靠 node 执行的 JS 文件，有些包的 bin 是 shell 脚本、甚至是编译好的
    原生可执行文件，强塞给 node 会直接报语法错/二进制加载错——这是真实存在的
    情况，不是臆想的边界。改成直接 `exec "$目标文件"`，交给内核按目标自己的
    shebang(JS 文件是 `#!/usr/bin/env node`，shell 脚本是 `#!/bin/sh` 之类)或者
    ELF 头自己决定怎么跑，不作任何假设——这样反而更简单，也不需要区分目标是什么
    类型。目标文件本身是否可执行(权限位)由它在 node_modules 下正常的目录递归
    各自打进归档时自带的原始权限位决定(zf.write() 读的是源文件自己的 mode，不
    是这里管的事)。exec 到真实文件而不是抄字节内容打到 ``.bin/`` 这个位置，是
    因为脚本内部经常有相对自己文件位置的 import/require 找同一个包下的其他文件
    (比如 vite 的 CLI 入口就是 ``import('../dist/node/cli.js')``)——抄字节挪了
    位置这类相对引用就全指错了，而 exec 到真实路径能保留 node 看到的
    ``__dirname``/``import.meta.url`` 就是目标文件真实所在的目录，跟直接执行原始
    符号链接的效果一致（实测复现过：真实 npm 装的 vite，把 ``.bin/vite`` 换成
    抄字节的普通文件后执行，报 ``ERR_MODULE_NOT_FOUND``，因为它试图从
    ``node_modules/dist/node/cli.js``(基于 ``.bin/`` 算的相对路径)而不是
    ``node_modules/vite/dist/node/cli.js``(基于真实位置算的相对路径)加载）。
    """
    return (
        "#!/bin/sh\n"
        'basedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n'
        f'exec "$basedir/{link_target}" "$@"\n'
    ).encode()


def _iter_archive_entries(
    directory: Path, prefix: str, *, root: Path
) -> Iterator[tuple[Path | bytes, str]]:
    """列出要打进归档的 (真实文件路径, 归档内相对路径)。

    自己实现遍历、不用 ``Path.rglob()``——rglob 不会跟进目录符号链接，直接用它的话
    ``node_modules`` 下 pnpm workspace 本地包的符号链接指向的内容会被静默漏掉（见
    ``_build_blade_os_archive`` 的说明）。``prefix`` 而不是事后 ``relative_to()``
    算相对路径，是因为跟进符号链接之后真实文件路径（在 workspace 别的包目录下）
    跟它在归档里"应该在哪"（符号链接自己的位置）已经对不上了，只能靠调用方显式传。

    用显式栈迭代、不用递归：早先手写过一版直接用 Python 函数递归实现这个遍历，
    构造一棵没有任何符号链接、纯粹靠嵌套深度堆出来的目录树，几百层就能把调用栈
    用光触发 ``RecursionError``（实测复现过）——不是符号链接或循环链接那类逻辑
    漏洞，是"用 Python 调用栈模拟遍历"这个实现方式本身对不可信输入（任意深的项目
    目录树）不安全，属于这一类实现方式结构性带来的问题，补一个深度上限只是把
    崩溃阈值往后挪，没有从根上解决。改成下面这种"栈里放目录内容的迭代器，用
    ``while`` 循环手动推进/回退"的写法后，遍历深度只受进程内存里这个 Python
    list 能装多少东西限制（同一台机器上可以轻松装下几十万层，远超任何真实项目
    会出现的深度），彻底不再有调用栈这回事，不会再因为目录嵌套深度本身崩溃。

    ``root`` 是安全边界（``source_dir`` 本身，全程不变）：项目代码是不可信
    输入，``node_modules`` 下的符号链接可以随便指——跟进之前必须确认目标真的落在
    项目自己的目录树里，不然一个 ``node_modules/leak -> /etc`` 就能把宿主机任意
    文件的内容当成"项目自己的文件"打进归档，而这份归档不仅会传给 Blade OS，还会
    落一份副本在项目 ``deploy/`` 目录下供用户下载（``_persist_deploy_archive``）
    ——变成一个服务端任意文件读取（跨用户隔离是本项目明确的平台安全不变量，见
    AGENTS.md，这里必须用强制校验，不能只指望项目代码不这么写）。目标越界就报错，
    不静默跳过——静默跳过会把一次恶意/异常输入伪装成"部署失败但看起来正常"，
    不如让打包这一步直接暴露问题。

    遍历量级：跟原来的 ``rglob("*")`` 同一个数量级(整棵树各走一遍，node_modules
    几千到几万个条目级别下测过是毫秒到几百毫秒级，比后面 docker build 那几十秒
    完全不是一个量级，不是瓶颈)。真正要小心的是符号链接跟进可能带来的重复遍历：
    ``.pnpm`` 内部版本化目录本身会被当成普通真实目录整体遍历（下面
    ``entry.name == ".pnpm"`` 那个分支专门跳过它），不跳过的话，同一份依赖会因为
    "作为 .pnpm 自己的一份、又作为每个引用它的符号链接跟进目标各一份"被反复打进
    归档好几遍——实测过一个只有 3 个依赖的最小 pnpm workspace 项目，一个 express
    包被重复打进归档 5 份，规模大一点的项目这个倍数会更夸张。跳过 ``.pnpm`` 顶层
    整体遍历后，需要哪个包的内容，只会通过实际引用到它的符号链接按需跟进一次，
    不会有这种放大。

    每个栈帧的第三个元素是从 ``root`` 到这一帧对应目录这条链路上已经走过的真实
    目录集合（入栈时把这一帧的目录自己并进去）：``node_modules`` 下的符号链接可以
    指回自己的上级目录（比如 ``node_modules/loop -> ..``），目标没越界（还在
    ``root`` 里面），escape 校验通不过拦下来——但跟进之后会一路绕回来又把同一个
    ``node_modules/loop`` 再走一遍，栈只增不减，同一层不断重复入栈，是一个能耗尽
    内存打崩服务端的入口，不只是打包失败那么简单。跟进符号链接前，目标要是已经
    在这条链路上，直接拒绝。

    ``_MAX_ARCHIVE_DEPTH`` 这个上限不再是为了防炸栈用的（改成显式栈迭代之后这类
    崩溃已经被结构性消除了，不管嵌套多少层都不会再报 ``RecursionError``）：留着
    是作为一个业务层的合理性上限——正常项目的目录嵌套深度远到不了这个量级，超过
    了更可能是异常或恶意构造的输入，直接拒绝比硬着头皮打出一份几百层深的归档
    更合理。
    """
    root_visiting: frozenset[Path] = frozenset({directory})
    if len(root_visiting) > _MAX_ARCHIVE_DEPTH:
        raise PublishError(f"{prefix or '.'} 目录嵌套过深（超过 {_MAX_ARCHIVE_DEPTH} 层），拒绝打包")
    stack: list[tuple[Iterator[Path], str, frozenset[Path]]] = [
        (iter(sorted(directory.iterdir())), prefix, root_visiting)
    ]
    while stack:
        entries, current_prefix, visiting_here = stack[-1]
        entry = next(entries, None)
        if entry is None:
            stack.pop()
            continue
        rel = f"{current_prefix}/{entry.name}" if current_prefix else entry.name
        try:
            if entry.is_symlink() and not entry.exists():
                if "node_modules" in entry.parts:
                    raise PublishError(f"{rel} 是指向不存在路径的符号链接，归档不完整")
                continue
            if entry.is_symlink():
                target = entry.resolve()
                escapes_root = target != root and root not in target.parents
                if target.is_dir():
                    if "node_modules" not in entry.parts:
                        continue
                    if escapes_root:
                        raise PublishError(
                            f"{rel} 是指向项目目录之外的符号链接（{target}），拒绝打包"
                        )
                    if target in visiting_here:
                        raise PublishError(
                            f"{rel} 是指向自己上级目录的循环符号链接（{target}），拒绝打包"
                        )
                    new_visiting = visiting_here | {target}
                    if len(new_visiting) > _MAX_ARCHIVE_DEPTH:
                        raise PublishError(f"{rel} 目录嵌套过深（超过 {_MAX_ARCHIVE_DEPTH} 层），拒绝打包")
                    stack.append((iter(sorted(target.iterdir())), rel, new_visiting))
                    continue
                if escapes_root:
                    raise PublishError(f"{rel} 是指向项目目录之外的符号链接（{target}），拒绝打包")
                if entry.parent.name == ".bin" and "node_modules" in entry.parts:
                    yield _bin_shim(os.readlink(entry)), rel
                    continue
                yield target, rel
                continue
            if entry.is_dir():
                if entry.name == ".pnpm" and entry.parent.name == "node_modules":
                    continue
                new_visiting = visiting_here | {entry}
                if len(new_visiting) > _MAX_ARCHIVE_DEPTH:
                    raise PublishError(f"{rel} 目录嵌套过深（超过 {_MAX_ARCHIVE_DEPTH} 层），拒绝打包")
                stack.append((iter(sorted(entry.iterdir())), rel, new_visiting))
                continue
            yield entry, rel
        except OSError as exc:
            if exc.errno == errno.ENAMETOOLONG:
                raise PublishError(
                    f"{rel} 目录嵌套过深（路径长度超出系统上限），拒绝打包"
                ) from exc
            raise


_MARKET_LISTING_FIELDS = (
    "id",
    "name",
    "summary",
    "icon",
    "category",
    "tags",
    "owner",
    "featured",
    "available",
    "install_count",
    "install_total",
    "version",
    "rating_avg",
    "rating_count",
    "published_at",
    "updated_at",
)


def _trim_market_listing(item: dict[str, Any]) -> dict[str, Any]:
    return {key: item.get(key) for key in _MARKET_LISTING_FIELDS}


class PublishService:
    def __init__(
        self,
        *,
        engine: Any,
        blade_os_client: BladeOsClient | None = None,
        agent_board_store: AgentBoardStore | None = None,
        public_host: str = "{HOST}",
        reconcile_grace_seconds: float = 300.0,
    ) -> None:
        self._engine = engine
        self._blade_os_client = blade_os_client or BladeOsClient()
        self._agent_board_store = agent_board_store
        self._public_host = public_host
        self._sync_lock = asyncio.Lock()
        self._reconcile_grace_seconds = reconcile_grace_seconds
        self._orphan_first_seen: dict[str, float] = {}
        self._reconcile_task: asyncio.Task[None] | None = None
        self._last_reconcile_at: float = 0.0
        self._reconcile_interval: float = 60.0
        self._deploy_cache: tuple[list[DeployRecord], float] = ([], 0.0)
        self._deploy_cache_ttl: float = 5.0
        self._deploy_cache_lock = asyncio.Lock()
        self._background_tasks: set[asyncio.Task[None]] = set()

    async def publish(
        self,
        *,
        session_id: str,
        user_id: str,
        username: str | None = None,
        app_dir: str | None = None,
        working_dir: str | None = None,
    ) -> PublishResult:
        raise PublishError(
            "blade deploy 已废弃：应用上线请改用软件工厂的 deploy 技能"
            "（生成 Dockerfile/docker-compose.yaml 后提交 Blade OS 托管，"
            "这样 Blade OS 的服务管理/应用管理才能感知到该应用）。"
            "已发布的旧应用可继续用 blade undeploy 下线。"
        )

    async def unpublish(
        self,
        *,
        session_id: str,
        user_id: str,
        username: str | None = None,
        app_name: str | None = None,
    ) -> dict[str, bool | str]:
        raise PublishError("BA 不再管理应用容器，请在 Blade OS 的应用管理中下线")


    def _published_external_url(
        self, analytics_store: Any, service_key: str, public_label: str, user_id: str
    ) -> str | None:
        """配了对外域名时,按发布信息里的 short_id 拼出已发布应用的对外访问地址;
        没配域名 / 拿不到 short_id 时返回 None(调用方回退 service_url)。"""
        if analytics_store is None or app_domain.published_app_domain() is None:
            return None
        try:
            row = analytics_store.get_by_service_key(service_key, user_id)
        except PermissionError:
            logger.warning(
                "external_url denied by owner mismatch: service_key=%s user_id=%s",
                service_key, user_id,
            )
            return None
        except Exception:
            return None
        short_id = str(row.short_id) if row is not None and row.short_id else ""
        return app_domain.published_app_url(public_label, short_id)

    async def deploy_to_blade_os(
        self,
        *,
        session_id: str,
        user_id: str,
        app_name: str | None = None,
        app_dir: str | None = None,
        working_dir: str | None = None,
        title: str | None = None,
        username: str | None = None,
        icon_name: str | None = None,
        icon_background: str | None = None,
        url_name: str | None = None,
        compose_params: DeployComposeParams,
    ) -> BladeOsDeployResult:
        logger.info(
            "deploy_to_blade_os icon submitted: session_id=%s icon_name=%r icon_background=%r",
            session_id, icon_name, icon_background,
        )
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        if not self._blade_os_client.is_configured():
            raise PublishError("blade-os 未配置，无法部署")
        project = await asyncio.to_thread(self._require_project, session_id)
        project_id = project.id
        app_name = project.name
        source_dir = await asyncio.to_thread(
            self._resolve_deploy_source_dir,
            session_id,
            user_id,
            app_dir=app_dir,
            working_dir=working_dir,
        )

        lookup = await self._lookup_blade_os_by_project(project_id)
        if not lookup.ok and lookup.state != "not_found":
            self._raise_for_lookup_failure(lookup)
        existing_name = (
            lookup.data.get("name") if lookup.ok and isinstance(lookup.data, dict) else None
        )
        if isinstance(existing_name, str) and existing_name:
            name = existing_name
            public_label = self._published_url_label_from_deploy_name(project_id, name)
        else:
            name = self._blade_os_deploy_name(project_id, url_name)
            public_label = self._published_url_label(url_name)

        analytics_app_id: str | None = None
        analytics_ready = False
        analytics_was_enabled = False
        existing_analytics: Any | None = None
        analytics_store: Any | None = None
        public_api_url = public_service_url("agent") or ""
        external_url: str | None = None
        try:
            from blade_agent.server.app_runtime import (
                archive_has_analytics,
                inject_analytics_into_archive,
            )
            from blade_agent.server.deps import get_analytics_store

            analytics_store = get_analytics_store()
            existing_analytics = await asyncio.to_thread(analytics_store.get_by_service_key, name, user_id)
            analytics_was_enabled = bool(
                existing_analytics is not None and existing_analytics.enabled is True
            )
            computed_service_url = _service_url_for("http", compose_params.host_port)
            archive = await asyncio.to_thread(
                _build_blade_os_archive,
                source_dir,
                managed_service_name=name,
                service_url=computed_service_url,
                compose_params=compose_params,
            )
            domain_mode = app_domain.app_domain() is not None
            if public_api_url or domain_mode:
                prepared_app_id = await asyncio.to_thread(
                    analytics_store.ensure_app,
                    service_key=name,
                    owner_id=user_id,
                    name=title or app_name,
                    app_name=app_name,
                    session_id=session_id,
                    enabled=analytics_was_enabled,
                )
                analytics_app_id = prepared_app_id
                external_url = await asyncio.to_thread(
                    self._published_external_url,
                    analytics_store, name, public_label, user_id
                )
                if external_url:
                    archive = await asyncio.to_thread(
                        _patch_archive_public_url, archive, external_url
                    )
            if public_api_url and analytics_app_id:
                archive = await asyncio.to_thread(
                    inject_analytics_into_archive,
                    archive,
                    endpoint=public_api_url,
                    app_id=analytics_app_id,
                )
                analytics_ready = await asyncio.to_thread(archive_has_analytics, archive)
        except PublishError:
            raise
        except PermissionError:
            logger.warning(
                "deploy_to_blade_os denied by owner mismatch: service_key=%s user_id=%s",
                name, user_id,
            )
            raise PublishError("访问统计准备失败，未提交部署，请重试")
        except Exception as exc:
            analytics_app_id = None
            analytics_ready = False
            logger.warning("failed to prepare analytics for %s", name, exc_info=True)
            raise PublishError("访问统计准备失败，未提交部署，请重试") from exc
        archive_rel_path = await self._persist_deploy_archive(source_dir, name, archive)
        result = await self._blade_os_client.upload_deployment(
            archive=archive,
            name=name,
            title=title or app_name,
            username=username,
            icon_name=icon_name,
            icon_background=icon_background,
            project_id=str(project_id),
        )
        if not result.ok:
            raise PublishError(f"部署到 Blade OS 失败：{result.reason}")
        data = result.data if isinstance(result.data, dict) else {}
        stored_service_url = (
            str(getattr(existing_analytics, "service_url", "") or "")
            if existing_analytics is not None
            else ""
        )
        deployment_service_url = str(data.get("service_url") or "") or stored_service_url
        route_enabled = bool(deployment_service_url)
        service_url_kwargs: dict[str, str | None] = {}
        fresh_service_url = str(data.get("service_url") or "")
        stored_port = _port_from_service_url(stored_service_url)
        if fresh_service_url:
            service_url_kwargs["service_url"] = fresh_service_url
        elif stored_port != compose_params.host_port:
            service_url_kwargs["service_url"] = computed_service_url
        try:
            if analytics_app_id and analytics_store is not None:
                await asyncio.to_thread(
                    analytics_store.ensure_app,
                    service_key=name,
                    owner_id=user_id,
                    deployment_id=str(data.get("id", "")) or None,
                    name=title or app_name,
                    app_name=app_name,
                    session_id=session_id,
                    status=str(data.get("status") or ""),
                    enabled=analytics_ready or route_enabled,
                    **service_url_kwargs,
                )
            elif not public_api_url and analytics_store is not None:
                await asyncio.to_thread(
                    analytics_store.ensure_app,
                    service_key=name,
                    owner_id=user_id,
                    deployment_id=str(data.get("id", "")) or None,
                    name=title or app_name,
                    app_name=app_name,
                    session_id=session_id,
                    status=str(data.get("status") or ""),
                    enabled=route_enabled,
                    **service_url_kwargs,
                )
        except Exception as exc:
            logger.warning("failed to update analytics deployment for %s", name, exc_info=True)
            raise PublishError("应用部署已提交，但访问统计状态更新失败，请重试发布") from exc
        return BladeOsDeployResult(
            id=str(data.get("id", "")),
            name=name,
            status=str(data.get("status", "")),
            service_url=data.get("service_url"),
            verify_url=_sandbox_verify_url(data.get("service_url")),
            external_url=await asyncio.to_thread(
                self._published_external_url,
                analytics_store, name, public_label, user_id
            ),
            archive_path=archive_rel_path,
        )

    async def get_deploy_online_summary(self, *, username: str) -> dict[str, Any]:
        """软件工厂首页统计栏、项目卡片小绿点用：当前用户名下部署到 blade-os 的
        服务里有几个在线，以及具体是哪几个项目。blade-os 未配置（本地/mock）时
        不算错误，直接告知前端"未接入"，前端据此隐藏这项统计，不展示成"0 个
        在线"（跟 D-09 未配置=跳过是同一个原则）。

        ``online_project_ids``：只有 upload_deployment 时带了 project_id 的服务
        才会出现在这里——这次改动之前部署的服务没有这个标签，要等下次重新
        上线才会补上，不会向前追溯（见 blade_os_client.upload_deployment）。
        """
        if not self._blade_os_client.is_configured():
            return {"configured": False, "online": 0, "total": 0, "online_project_ids": []}
        result = await self._blade_os_client.list_deployments(owner=username)
        if not result.ok:
            return {"configured": True, "online": 0, "total": 0, "online_project_ids": []}
        items = result.data if isinstance(result.data, list) else []
        running = [item for item in items if isinstance(item, dict) and item.get("status") == "running"]
        online_project_ids = sorted({str(item["project_id"]) for item in running if item.get("project_id")})
        return {
            "configured": True,
            "online": len(running),
            "total": len(items),
            "online_project_ids": online_project_ids,
        }

    async def get_published_app_for_proxy(self, short_id: str) -> dict[str, Any] | None:
        """按发布域名里的 short_id 找可反代应用。

        代理入口不能只信本地 analytics 表:deploy 上传后 Blade OS 后台异步 bring
        online,如果用户直接打开发布域名而没有先轮询 status,本地行可能还停在
        pending/空 service_url。这里在本地未命中 running 时,按 service_key 主动
        刷新一次 Blade OS 状态,让浏览器直达 URL 也能补齐状态。
        """
        from blade_agent.server.deps import get_analytics_store

        analytics_store = get_analytics_store()
        app = await asyncio.to_thread(analytics_store.get_app_by_short_id, short_id)
        if app is not None:
            return app
        record_getter = getattr(analytics_store, "get_app_record_by_short_id", None)
        record = await asyncio.to_thread(record_getter, short_id) if callable(record_getter) else None
        if not isinstance(record, dict):
            return None
        service_key = str(record.get("service_key") or "")
        owner_id = str(record.get("owner_id") or "")
        if not service_key or not owner_id or not self._blade_os_client.is_configured():
            return None
        result = await self._blade_os_client.find_deployment(service_key)
        if not result.ok or not isinstance(result.data, dict):
            return None
        managed = result.data
        try:
            await asyncio.to_thread(
                analytics_store.update_deployment_state,
                service_key=service_key,
                owner_id=owner_id,
                deployment_id=str(managed.get("id") or "") or None,
                status=str(managed.get("status") or ""),
                **_service_url_update_kwargs(
                    status=str(managed.get("status") or ""),
                    service_url=str(managed.get("service_url") or ""),
                ),
            )
        except Exception:
            logger.debug("failed to refresh published app proxy state for %s", service_key, exc_info=True)
            return None
        return await asyncio.to_thread(analytics_store.get_app_by_short_id, short_id)

    async def _persist_deploy_archive(self, source_dir: Path, app_name: str, archive: bytes) -> str | None:
        """把打好的归档也落一份在项目自己的 deploy/ 目录下，方便用户在"项目文件"里
        直接看到、下载、自己动手部署；只是给人看的副本，上传给 blade-os 走的是内存里的
        同一份 bytes，这里写失败不影响部署本身。"""
        rel_path = f"deploy/{_safe_app_key(app_name)}.zip"
        try:
            await asyncio.to_thread(_write_under_dir_no_symlink_race, source_dir, rel_path, archive)
        except Exception:
            logger.warning(
                "failed to persist blade-os deploy archive copy: dir=%s app=%s",
                source_dir, app_name, exc_info=True,
            )
            return None
        return rel_path

    async def get_blade_os_deploy(self, *, session_id: str, user_id: str) -> dict[str, Any]:
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        await self._maybe_trigger_review_summary_regen(session_id, row)
        external_url: str | None = None
        if app_domain.published_app_domain() is not None:
            try:
                from blade_agent.server.deps import get_analytics_store

                project_id = await asyncio.to_thread(self._require_project_id, session_id)
                row_name = row.get("name")
                deploy_name = row_name if isinstance(row_name, str) and row_name else self._blade_os_deploy_name(project_id)
                analytics_store = get_analytics_store()
                await asyncio.to_thread(
                    analytics_store.update_deployment_state,
                    service_key=deploy_name,
                    owner_id=user_id,
                    deployment_id=str(row.get("id") or "") or None,
                    status=str(row.get("status") or ""),
                    **_service_url_update_kwargs(
                        status=str(row.get("status") or ""),
                        service_url=str(row.get("service_url") or ""),
                    ),
                )
                external_url = await asyncio.to_thread(
                    self._published_external_url,
                    analytics_store,
                    deploy_name,
                    self._published_url_label_from_deploy_name(project_id, deploy_name),
                    user_id,
                )
            except PermissionError:
                logger.warning(
                    "get_blade_os_deploy denied by owner mismatch: service_key=%s user_id=%s",
                    deploy_name, user_id,
                )
                external_url = None
            except Exception:
                external_url = None
        return {
            **row,
            "verify_url": _sandbox_verify_url(row.get("service_url")),
            "external_url": external_url,
        }

    async def _maybe_trigger_review_summary_regen(self, session_id: str, row: dict[str, Any]) -> None:
        """应用发了真正的新版本(不是重新部署同内容)时,后台重算 AI 评价总结。

        这里而不是 ``deploy_to_blade_os`` 里判断:``upload_deployment`` 只是把
        归档扔给 blade-os、立刻返回(202,`bring_online` 是异步跑的),那次响应
        里的 `version` 是部署开始前的旧值,不是这次部署完成后的新值——真正
        反映"版本变没变"的时机是这里:`deploy.sh status` 反复轮询,轮到
        `version` 已经被 blade-os 后台跑完 `record_revision()` 更新过的那次。

        触发前用 ``try_claim_market_version`` 认领这个 (listing_id, version):
        已经有 >= 这个版本的结果被认领/完成时不重复触发,拿到的 token 要
        原样带给后台任务全程——这一套是几轮 review 逐步收敛出来的,不是
        一次到位的:

        - 占位/撤销(第一版)盖不住"进程在任务跑完前重启"。
        - 改成"只认成功、完全不占位"(第二版)又会让版本号更小、执行更慢
          的任务在版本号更大的任务完成之后,用过期总结把它覆盖掉。
        - 认领 + 过期窗口(第三版)解决了触发层面的去重,但同一版本号被
          重新认领(原任务只是慢、没真的死)时无法区分新旧两次认领,且
          "PATCH 前查一次"本身留了一个 TOCTOU 窗口——查完到 PATCH 响应
          回来之间,版本号更大的任务完全可能抢先完整跑完一轮。
        - token + 进程内锁(第四版)堵住了单进程内的这些窗口,但
          多实例部署下同一个 project 可能有多个协作者
          (``AgentBoardProjectMember``),gateway 按 user_id 粘性路由,
          不同协作者的请求可能落在不同 ba 实例上——进程内 ``asyncio.Lock``
          管不到另一个进程,``try_claim_market_version`` 原来"先 SELECT、
          Python 里判断、再写回去"的写法在跨实例并发下也是经典的
          lost-update 竞态。
        - 现在(第五版):认领/完成/释放全部改成数据库层面的原子条件
          ``UPDATE``(见 ``_project_market_version_store.py`` 模块
          docstring),"查 + 写 + 落库"整个关键区间用
          ``AgentBoardStore.market_version_lock``——PG 模式下是跨实例的
          会话级 advisory lock,SQLite 模式(本身就是单机单进程)下退化成
          进程内锁。
        """
        version = row.get("version")
        listing_id = row.get("listing_id")
        if not isinstance(version, int) or not listing_id or self._agent_board_store is None:
            return
        project_id = await asyncio.to_thread(self._require_project_id, session_id)
        token = await asyncio.to_thread(
            self._agent_board_store.try_claim_market_version,
            project_id, listing_id, version,
            stale_after_seconds=_REVIEW_SUMMARY_CLAIM_STALE_SECONDS,
        )
        if token is None:
            return
        task = asyncio.create_task(
            self._regenerate_market_review_summary(
                session_id, listing_id, project_id, version, token,
            ),
            name=f"review-summary:{listing_id}",
        )
        self._background_tasks.add(task)
        task.add_done_callback(self._background_tasks.discard)

    async def _write_review_summary_and_complete(
        self, store: AgentBoardStore, *,
        project_id: int, listing_id: str, version: int, token: str, summary: str,
    ) -> None:
        """把"校验认领是否仍然有效 → PATCH 回写 blade-os → 落库 complete"
        这段关键区间包进 per-project 锁——不管这次是回写一份真总结还是
        清空(``summary=""``),都要防止被更新版本的写入乱序覆盖,道理跟
        ``_regenerate_market_review_summary`` 顶部文档字符串说的一样。
        失败时调用方(``_regenerate_market_review_summary``)负责在自己
        的 except 块里 release,这里只处理"进了锁之后"的失败。"""
        async with store.market_version_lock(project_id):
            if not await asyncio.to_thread(store.is_market_version_still_claimed, project_id, listing_id, version, token):
                return
            write_result = await self._blade_os_client.update_review_summary(
                listing_id, ai_review_summary=summary,
            )
            if not write_result.ok:
                logger.warning(
                    "review summary regen: 回写失败 listing_id=%s reason=%s",
                    listing_id, write_result.reason,
                )
                await asyncio.to_thread(store.release_market_version_claim, project_id, listing_id, version, token)
                return
            await asyncio.to_thread(store.complete_market_version, project_id, listing_id, version, token)

    async def _regenerate_market_review_summary(
        self, session_id: str, listing_id: str, project_id: int, version: int, token: str,
    ) -> None:
        """后台任务:拉当前评价列表,用发布会话自己的 LLM 总结后回写。评价数
        为 0 时清空远端的旧总结(而不是原地 complete 不管它)——评价被删除
        /下架导致数量归零后,之前生成的总结描述的是已经不存在的评价,继续
        挂在市场页面上是过时的误导信息,而且只要评价数一直是 0,后续版本
        每次都会走这个分支、永远不会触发清理(Codex review 抓到的问题)。
        任一步失败或者中途抛异常都调 ``release_market_version_claim``——
        只在自己仍然精确匹配当前认领(listing_id、version、token 三者)时
        才清空,不影响期间可能已经被更新版本或者重新认领顶替掉的在途认领;
        成功时调 ``complete_market_version``,同样带着这套精确匹配保护。

        真正回写(耗时最长的"生成总结"之后)前,把"校验认领是否仍然有效 →
        PATCH → 落库 complete"整段放进 per-project 锁(见
        ``_write_review_summary_and_complete``)——只在 PATCH 前查一次
        自己是不是 owner 挡不住 TOCTOU:查完到 PATCH 响应回来之间,版本号
        更大的任务完全可能在这段窗口里抢先完整跑完一轮、拿到锁、写完并
        complete;锁把这段关键区间变成互斥的,版本号更小的任务进锁后
        重新查一次,读到的是版本号更大的任务已经落库的最新状态,会正确地
        放弃,不会把已经写好的新结果覆盖掉。"""
        store = self._agent_board_store
        try:
            reviews_result = await self._blade_os_client.list_market_reviews(listing_id)
            if not reviews_result.ok:
                logger.warning(
                    "review summary regen: 拉取评价失败 listing_id=%s reason=%s",
                    listing_id, reviews_result.reason,
                )
                if store is not None:
                    await asyncio.to_thread(store.release_market_version_claim, project_id, listing_id, version, token)
                return
            rows = reviews_result.data if isinstance(reviews_result.data, list) else []
            comments = [
                row.get("comment") for row in rows
                if isinstance(row, dict) and row.get("comment")
            ]
            if not comments:
                if store is None:
                    return
                await self._write_review_summary_and_complete(
                    store, project_id=project_id, listing_id=listing_id,
                    version=version, token=token, summary="",
                )
                return
            summary = await self._engine.generate_market_review_summary(session_id, comments)
            if not summary:
                if store is not None:
                    await asyncio.to_thread(store.release_market_version_claim, project_id, listing_id, version, token)
                return
            if store is None:
                return
            await self._write_review_summary_and_complete(
                store, project_id=project_id, listing_id=listing_id,
                version=version, token=token, summary=summary,
            )
        except Exception:
            logger.warning(
                "review summary regen failed: session_id=%s listing_id=%s",
                session_id, listing_id, exc_info=True,
            )
            if store is not None:
                await asyncio.to_thread(store.release_market_version_claim, project_id, listing_id, version, token)

    async def get_blade_os_deploy_logs(
        self, *, session_id: str, user_id: str, tail: int = 200,
    ) -> dict[str, Any]:
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        result = await self._blade_os_client.get_deployment_logs(row["id"], tail=max(1, min(tail, 10000)))
        if not result.ok:
            raise PublishError(f"获取日志失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    async def blade_os_deploy_action(
        self, *, session_id: str, user_id: str, action: str, username: str | None = None,
    ) -> dict[str, Any]:
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        project_id = await asyncio.to_thread(self._require_project_id, session_id)
        lookup = await self._lookup_blade_os_by_project(project_id)
        if not lookup.ok:
            if action != "delete" or lookup.state != "not_found":
                self._raise_for_lookup_failure(lookup)
            deploy_name = self._blade_os_deploy_name(project_id)
            try:
                from blade_agent.server.deps import get_analytics_store

                analytics_store = get_analytics_store()
                snapshot = await asyncio.to_thread(analytics_store.get_by_service_key, deploy_name, user_id)
                if snapshot is None:
                    return {"ok": True}
                confirm = await self._lookup_blade_os_by_project(project_id)
                if confirm.ok:
                    raise PublishError("应用部署状态已变化，请刷新后重试")
                if confirm.state != "not_found":
                    self._raise_for_lookup_failure(confirm)
                marked = await asyncio.to_thread(
                    analytics_store.mark_deleted_if_unchanged,
                    service_key=deploy_name,
                    owner_id=user_id,
                    expected_updated_at=str(snapshot.updated_at),
                )
                if not marked:
                    raise PublishError("应用部署状态已变化，请刷新后重试")
            except PublishError:
                raise
            except Exception as exc:
                raise PublishError("应用已拆除，但访问统计状态更新失败，请重试") from exc
            return {"ok": True}
        row = lookup.data if isinstance(lookup.data, dict) else {}
        row_name = row.get("name")
        deploy_name = row_name if isinstance(row_name, str) else self._blade_os_deploy_name(project_id)
        delete_snapshot: Any | None = None
        if action == "delete":
            try:
                from blade_agent.server.deps import get_analytics_store

                delete_snapshot = await asyncio.to_thread(
                    get_analytics_store().get_by_service_key,
                    deploy_name, user_id
                )
            except Exception as exc:
                raise PublishError("访问统计状态读取失败，未执行拆除，请重试") from exc
        if action in ("stop", "delete"):
            method = {
                "stop": self._blade_os_client.stop_deployment,
                "delete": self._blade_os_client.delete_deployment,
            }[action]
            result = await method(row["id"], username=username)
        else:
            method = {
                "start": self._blade_os_client.start_deployment,
                "retry": self._blade_os_client.retry_deployment,
            }[action]
            result = await method(row["id"])
        if not result.ok:
            raise PublishError(f"{action} 失败：{result.reason}")
        data = dict(result.data) if isinstance(result.data, dict) else {}
        if action == "delete":
            try:
                from blade_agent.server.deps import get_analytics_store

                analytics_store = get_analytics_store()
                if delete_snapshot is not None:
                    marked = await asyncio.to_thread(
                        analytics_store.mark_deleted_if_unchanged,
                        service_key=deploy_name,
                        owner_id=user_id,
                        expected_updated_at=str(delete_snapshot.updated_at),
                    )
                    if not marked:
                        raise PublishError("应用部署状态已变化，请刷新后确认")
            except Exception as exc:
                logger.warning(
                    "failed to disable analytics after deleting session=%s",
                    session_id,
                    exc_info=True,
                )
                raise PublishError("应用已拆除，但访问统计状态更新失败，请重试") from exc
            data["ok"] = True
        return data or {"ok": True}

    async def change_blade_os_icon(
        self, *, session_id: str, user_id: str, icon_name: str, icon_background: str,
    ) -> dict[str, Any]:
        """事后单独换图标——不需要重新部署（`deploy.sh up`）整个服务。之前只能
        靠重新走一遍 up 才能换图标，那样等于为了换个图标白白重建一次容器，跟
        SKILL.md「不要为了不确定的问题就 down+up 重新构建」的既有原则矛盾。"""
        logger.info(
            "change_blade_os_icon icon submitted: session_id=%s icon_name=%r icon_background=%r",
            session_id, icon_name, icon_background,
        )
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        result = await self._blade_os_client.change_icon(
            row["id"], icon_name=icon_name, icon_background=icon_background,
        )
        if not result.ok:
            raise PublishError(f"换图标失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {"ok": True}

    async def search_icons(self, *, category: str | None = None) -> dict[str, Any]:
        """受控图标目录浏览——跟具体部署会话无关（不像 change_blade_os_icon
        需要 `_require_owned_session`/`_find_blade_os_deploy_or_error` 定位到某个
        部署），是纯转发，只是不让路由跳过这一层直接摸 `_blade_os_client`。"""
        if not self._blade_os_client.is_configured():
            raise PublishError("blade-os 未配置")
        result = await self._blade_os_client.search_icons(category=category)
        if not result.ok:
            raise PublishError(f"图标检索失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {"results": []}


    async def get_market_categories(self) -> dict[str, Any]:
        result = await self._blade_os_client.get_market_categories()
        if not result.ok:
            raise PublishError(f"获取市场分类失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {"categories": []}

    async def list_market_listings(
        self, *, q: str = "", category: str = "", sort: str = "recent", limit: int = 60
    ) -> dict[str, Any]:
        """市场目录的只读浏览（导航「应用市场」页签用）。上游无分页、全量返回，
        这里截断；字段按白名单裁剪，见 `_trim_market_listing`。"""
        result = await self._blade_os_client.list_market_listings(
            q=q, category=category, sort=sort
        )
        if not result.ok:
            raise PublishError(f"获取市场应用失败：{result.reason}")
        raw = result.data if isinstance(result.data, list) else []
        items = [
            _trim_market_listing(item) for item in raw[: max(1, limit)] if isinstance(item, dict)
        ]
        return {"items": items}

    async def get_market_listing_access(self, listing_id: str) -> dict[str, Any]:
        """「打开」一个市场应用所需的最小信息。"""
        result = await self._blade_os_client.get_market_listing(listing_id)
        if not result.ok:
            raise PublishError(f"获取应用地址失败：{result.reason}")
        data = result.data if isinstance(result.data, dict) else {}
        if data.get("status") != "published":
            raise PublishError("应用不存在或已下架")
        return {
            "name": data.get("name") or "",
            "service_url": data.get("service_url") or "",
            "public_url": data.get("public_url") or "",
            "service_status": data.get("service_status") or "",
        }

    async def publish_to_market(
        self,
        *,
        session_id: str,
        user_id: str,
        summary: str,
        description: str,
        category: str,
        tags: list[str] | None = None,
        name: str | None = None,
        username: str | None = None,
    ) -> dict[str, Any]:
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        row_title = row.get("title")
        result = await self._blade_os_client.publish_to_market(
            service_id=row["id"],
            summary=summary,
            description=description,
            category=category,
            tags=tags,
            name=row_title if isinstance(row_title, str) and row_title else name,
            username=username,
        )
        if not result.ok:
            raise PublishError(f"发布到应用市场失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    async def get_market_status(self, *, session_id: str, user_id: str) -> dict[str, Any]:
        """从服务记录里直接投影市场关联字段——``find_deployment`` 返回的
        ``ManagedServiceOut`` 本来就带 ``listing_id``/``market_status`` 等,不需要
        额外调一个市场专属的状态接口。"""
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        return {
            "listing_id": row.get("listing_id"),
            "market_status": row.get("market_status"),
            "market_installs": row.get("market_installs"),
            "market_removed_reason": row.get("market_removed_reason"),
        }

    async def unpublish_from_market(
        self,
        *,
        session_id: str,
        user_id: str,
        username: str | None = None,
        reason: str | None = None,
    ) -> dict[str, Any]:
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        listing_id = row.get("listing_id")
        if not listing_id:
            raise PublishError("应用尚未发布到应用市场")
        result = await self._blade_os_client.unpublish_from_market(
            listing_id, username=username, reason=reason,
        )
        if not result.ok:
            raise PublishError(f"从应用市场下架失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    async def upload_market_screenshot(
        self,
        *,
        session_id: str,
        user_id: str,
        image: bytes,
        filename: str,
        mime: str,
        username: str | None = None,
    ) -> dict[str, Any]:
        """给已发布的市场条目传一张截图——必须先发布(有 listing_id)才有截图
        可挂,跟 unpublish_from_market 同一个前置条件。"""
        await asyncio.to_thread(self._require_owned_session, session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        listing_id = row.get("listing_id")
        if not listing_id:
            raise PublishError("应用尚未发布到应用市场")
        result = await self._blade_os_client.upload_market_screenshot(
            listing_id, image=image, filename=filename, mime=mime, username=username,
        )
        if not result.ok:
            raise PublishError(f"上传截图失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    def _published_url_label(self, url_name: str | None = None) -> str:
        return _normalize_public_url_name(url_name) or ""

    def _published_url_label_from_deploy_name(self, project_id: int, deploy_name: str) -> str:
        prefix = "app/app-"
        if not deploy_name.startswith(prefix):
            return ""
        label = deploy_name[len(prefix):]
        return "" if label == str(project_id) else label

    def _blade_os_deploy_name(self, project_id: int, url_name: str | None = None) -> str:
        slug = _normalize_public_url_name(url_name)
        label = slug or str(project_id)
        return f"app/app-{label}"

    def _require_project(self, session_id: str) -> AgentBoardProject:
        """把"这个会话属于哪个软件工厂项目"作为部署判定的唯一依据,现查而不是
        依赖任何环境变量/请求体快照——避免"项目是会话建立之后才关联上的,缓存
        的旧值还是没有项目"这类时序不确定性。查不到就是明确的前置条件失败,
        不静默退化成按 session_id 部署(那正是老版 `blade deploy` 与 `deploy.sh`
        并存时踩过的"两条路径打架"的同一类问题)。返回完整的项目对象(不只是
        id)——deploy_to_blade_os 还要用 project.name 给没传 app_name 的调用兜底。"""
        project = self._agent_board_store.get_by_session(session_id) if self._agent_board_store else None
        if project is None:
            raise PublishProjectRequiredError(
                "此会话还没有关联软件工厂项目，需要先创建/关联项目才能上线，"
                "请调用 project-management 建好项目后再重试。"
            )
        return project

    def _require_project_id(self, session_id: str) -> int:
        return self._require_project(session_id).id

    @staticmethod
    def _pick_canonical_row(rows: list[dict[str, Any]]) -> dict[str, Any]:
        """project_id 查到多行(历史遗留重复部署)时的确定性取舍:优先 running 里
        updated_at 最新的一行;没有 running 的就在全部命中行里取 updated_at 最新
        的一行。不做自动合并,其余行原样留着,由人工去 blade-os 服务管理页面
        处理(存量重复数据不在这次改动的清理范围内)。"""
        running = [r for r in rows if r.get("status") == "running"]
        pool = running or rows
        return max(pool, key=lambda r: r.get("updated_at") or "")

    async def _lookup_blade_os_by_project(self, project_id: int) -> BladeOsResult:
        """一个软件工厂项目只对应一个应用,project_id 查到的行天然就是"这个
        项目的部署",不需要再按 app_name/title 过滤——app_name 是 agent 部署
        那一刻现场起的展示性字符串,换会话/换措辞都可能不一致,拿它筛选反而
        会重新引入"识别不稳定"的问题。"""
        result = await self._blade_os_client.find_deployments_by_project(project_id)
        if not result.ok:
            return result
        rows = [r for r in result.data if isinstance(r, dict)] if isinstance(result.data, list) else []
        if not rows:
            return BladeOsResult(ok=False, reason="未找到部署记录", state="not_found")
        return BladeOsResult(ok=True, state="ok", data=self._pick_canonical_row(rows))

    @staticmethod
    def _raise_for_lookup_failure(result: BladeOsResult) -> None:
        if result.state == "unreachable":
            raise BladeOsUnreachableError("无法连接 Blade OS，请稍后重试；这不代表应用已下线或部署失败")
        if result.state == "not_found":
            raise BladeOsDeployNotFoundError("应用尚未部署到 Blade OS")
        raise BladeOsUpstreamError(f"Blade OS 服务异常：{result.reason or '请稍后重试'}")

    async def _find_blade_os_deploy_or_error(self, session_id: str) -> dict[str, Any]:
        project_id = await asyncio.to_thread(self._require_project_id, session_id)
        result = await self._lookup_blade_os_by_project(project_id)
        if not result.ok:
            self._raise_for_lookup_failure(result)
        return result.data if isinstance(result.data, dict) else {}

    async def list_apps(
        self,
        *,
        user_id: str,
        session_ids: set[str] | None = None,
    ) -> list[dict[str, Any]]:
        self.trigger_reconcile()
        records = await self._list_deploys_cached()
        records = [r for r in records if r.user_id == user_id]
        if session_ids is not None:
            records = [r for r in records if r.session_id in session_ids]
        items = [self._record_to_dict(record) for record in records]
        by_identity = {(item["session_id"], item["name"]): item for item in items}
        try:
            from blade_agent.server.deps import get_analytics_store

            analytics_apps = await asyncio.to_thread(get_analytics_store().list_owned_apps, user_id)
            managed_by_name: dict[str, dict[str, Any]] = {}
            managed_refresh_succeeded = False
            if analytics_apps and self._blade_os_client.is_configured():
                result = await self._blade_os_client.list_deployments()
                if result.ok and isinstance(result.data, list):
                    managed_refresh_succeeded = True
                    managed_by_name = {
                        str(row.get("name")): row
                        for row in result.data
                        if isinstance(row, dict) and row.get("name")
                    }
                elif not result.ok:
                    logger.warning(
                        "failed to refresh Blade OS deployments for app list: %s",
                        result.reason,
                    )
            for analytics in analytics_apps:
                session_id = analytics["session_id"]
                app_name = analytics["app_name"]
                if not session_id or not app_name:
                    continue
                if session_ids is not None and session_id not in session_ids:
                    continue
                key = (session_id, app_name)
                item = by_identity.get(key)
                managed = managed_by_name.get(str(analytics["service_key"]))
                if managed is not None:
                    try:
                        update_kwargs = _service_url_update_kwargs(
                            status=str(managed.get("status") or ""),
                            service_url=str(managed.get("service_url") or ""),
                        )
                        await asyncio.to_thread(
                            get_analytics_store().update_deployment_state,
                            service_key=str(analytics["service_key"]),
                            owner_id=user_id,
                            deployment_id=str(managed.get("id") or "") or None,
                            status=str(managed.get("status") or ""),
                            expected_updated_at=str(analytics["updated_at"]),
                            **update_kwargs,
                        )
                    except Exception:
                        logger.debug(
                            "failed to persist refreshed Blade OS state for %s",
                            analytics["service_key"],
                            exc_info=True,
                        )
                    managed_item = self._analytics_app_to_dict(
                        analytics, managed, deployment_present=True
                    )
                    if item is None:
                        by_identity[key] = managed_item
                        items.append(managed_item)
                    else:
                        item.clear()
                        item.update(managed_item)
                    continue
                if item is None:
                    if not analytics.get("deployment_id") and managed_refresh_succeeded:
                        continue
                    if managed_refresh_succeeded and analytics.get("status") != "deleted":
                        try:
                            marked = await asyncio.to_thread(
                                get_analytics_store().mark_deleted_if_unchanged,
                                service_key=str(analytics["service_key"]),
                                owner_id=user_id,
                                expected_updated_at=str(analytics["updated_at"]),
                            )
                            if marked:
                                analytics["status"] = "deleted"
                                analytics["enabled"] = False
                        except Exception:
                            logger.debug(
                                "failed to persist deleted Blade OS state for %s",
                                analytics["service_key"],
                                exc_info=True,
                            )
                    stored_deleted = analytics.get("status") == "deleted"
                    deployment_present = not managed_refresh_succeeded and not stored_deleted
                    fallback = {
                        "status": (
                            "exited"
                            if managed_refresh_succeeded or stored_deleted
                            else analytics.get("status")
                        ),
                        "service_url": analytics.get("service_url"),
                        "created_at": analytics.get("created_at"),
                    }
                    item = self._analytics_app_to_dict(
                        analytics,
                        fallback,
                        deployment_present=deployment_present,
                    )
                    by_identity[key] = item
                    items.append(item)
                else:
                    item["analytics_app_id"] = analytics["analytics_app_id"]
        except Exception:
            logger.debug("failed to merge analytics apps into published app list", exc_info=True)
        return items

    async def _list_deploys_cached(self) -> list[DeployRecord]:
        cached, expires = self._deploy_cache
        now = time.monotonic()
        if now < expires:
            return list(cached)
        async with self._deploy_cache_lock:
            cached, expires = self._deploy_cache
            now = time.monotonic()
            if now < expires:
                return list(cached)
            records: list[DeployRecord] = []
            self._deploy_cache = (records, now + self._deploy_cache_ttl)
            return list(records)

    def _invalidate_deploy_cache(self) -> None:
        self._deploy_cache = ([], 0.0)

    async def get_app(self, *, session_id: str, user_id: str, app_name: str | None = None) -> dict[str, Any]:
        record = await self._require_owned_deploy(session_id, user_id, app_name=app_name)
        return self._record_to_dict(record)

    async def get_logs(
        self, *, session_id: str, user_id: str, app_name: str | None = None, tail: int = 100,
    ) -> dict[str, Any]:
        raise PublishError("应用日志由 Blade OS 管理，请在 Blade OS 的应用管理中查看")

    async def reconcile(self) -> None:
        return

    def trigger_reconcile(self) -> None:
        if not self._blade_os_client.is_configured():
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        if self._reconcile_task is not None and not self._reconcile_task.done():
            return
        now = loop.time()
        if now - self._last_reconcile_at < self._reconcile_interval:
            return
        if self._sync_lock.locked():
            return
        self._last_reconcile_at = now
        self._reconcile_task = loop.create_task(self._reconcile_background())

    async def _reconcile_background(self) -> None:
        try:
            await self.reconcile()
        except Exception:
            logger.warning("background reconcile failed", exc_info=True)

    def _resolve_root_dir(self, session_id: str, user_id: str, app_dir: str) -> Path:
        """将容器绝对路径解析为宿主目录，不要求 ``blade-app.yaml`` 存在——
        blade-os 部署这条路径认的是 ``deploy/`` 目录,不是旧的单容器清单。"""
        if not app_dir.startswith("/root/"):
            raise PublishError("app_dir 必须是 /root/ 下的绝对路径")
        rel_path = Path(app_dir[len("/root/"):])
        parts = list(rel_path.parts)
        if not parts or any(p in ("..", "") for p in parts):
            raise PublishError("app_dir 路径无效")
        self._engine.session_manager.resolve_user_home(user_id)
        user_home = self._engine.session_manager.user_home_for_session(session_id)
        if user_home is None:
            root_dir = self._engine.session_manager.sandbox_workspace_for_session(session_id) / ".root"
            if not root_dir.is_dir():
                raise PublishError("无法解析 app_dir：未注册用户目录且沙盒 .root 不存在")
            user_home = root_dir
        first_dir = user_home / parts[0]
        alias_dir = user_home / f"x{parts[0]}"
        root = first_dir if first_dir.exists() or not alias_dir.exists() else alias_dir
        resolved = root.joinpath(*parts[1:]).resolve() if len(parts) > 1 else root.resolve()
        if not resolved.is_relative_to(user_home.resolve()):
            raise PublishError("app_dir 路径越界")
        if not resolved.is_dir():
            raise PublishError(f"app_dir 目录不存在：{app_dir}")
        return resolved

    def _resolve_deploy_source_dir(
        self,
        session_id: str,
        user_id: str,
        *,
        app_dir: str | None,
        working_dir: str | None,
    ) -> Path:
        """给 blade-os 部署用:解析出要打包的目录。``deploy/docker-compose.yaml``/
        ``meta.yaml`` 不要求预先存在——唯一支持的部署流程是参数化流程，这两个
        文件本来就是服务端现生成、注入进归档的（见 ``_build_blade_os_archive``），
        不需要、也不采信项目目录里已经有的同名文件。"""
        if app_dir:
            source_dir = self._resolve_root_dir(session_id, user_id, app_dir)
        else:
            workspace = self._engine.session_manager.sandbox_workspace_for_session(session_id)
            source_dir = workspace
            if working_dir:
                raw = Path(working_dir)
                if raw.is_absolute():
                    raise PublishError("工作目录必须是 workspace 内的相对路径")
                candidate = (workspace / raw).resolve()
                try:
                    candidate.relative_to(workspace.resolve())
                except ValueError as exc:
                    raise PublishError("工作目录必须位于 workspace 内") from exc
                if not candidate.is_dir():
                    raise PublishError(f"工作目录不存在：{working_dir}")
                source_dir = candidate
        return source_dir

    def _require_owned_session(self, session_id: str, user_id: str) -> None:
        session = self._engine.get_session(session_id)
        if session is None:
            raise PublishError("会话不存在")
        if session.user_id != user_id:
            raise PublishError("无权发布该会话")

    async def _require_owned_deploy(
        self, session_id: str, user_id: str, *, app_name: str | None = None,
    ) -> DeployRecord:
        raise PublishError("BA 不再管理应用容器，请在 Blade OS 的应用管理中操作")

    def _url(self, host_port: int) -> str:
        return f"http://{self._public_host}:{host_port}"

    def _analytics_app_to_dict(
        self,
        analytics: dict[str, Any],
        managed: dict[str, Any],
        *,
        deployment_present: bool,
    ) -> dict[str, Any]:
        raw_status = str(managed.get("status") or "").lower()
        if raw_status == "running":
            status: DeployStatus = "running"
        elif raw_status in _BLADE_OS_TRANSIENT_STATUSES:
            status = "restarting"
        else:
            status = "exited"
        created_at_raw = (
            managed.get("created_at")
            or managed.get("createdAt")
            or analytics.get("created_at")
            or 0
        )
        try:
            created_at = float(created_at_raw)
        except (TypeError, ValueError):
            try:
                created_at = datetime.fromisoformat(
                    str(created_at_raw).replace("Z", "+00:00")
                ).timestamp()
            except ValueError:
                created_at = 0.0
        return {
            "session_id": str(analytics.get("session_id") or ""),
            "name": str(analytics.get("app_name") or analytics.get("name") or ""),
            "analytics_app_id": str(analytics.get("analytics_app_id") or "") or None,
            "deployment_source": "blade_os",
            "deployment_present": deployment_present,
            "url": (
                str(managed.get("public_url") or managed.get("service_url") or "")
                if deployment_present else ""
            ),
            "host_port": 0,
            "app_port": 0,
            "icon": "",
            "open_in": "newTab",
            "created_at": created_at,
            "status": status,
            "os_app_id": str(analytics.get("service_key") or ""),
            "os_registered": True,
        }

    def _record_to_dict(self, record: DeployRecord) -> dict[str, Any]:
        analytics_app_id: str | None = None
        try:
            from blade_agent.server.deps import get_analytics_store

            analytics = get_analytics_store().get_by_service_key(
                f"app/{generate_os_app_id(record.session_id, record.name)}",
                record.user_id,
            )
            analytics_app_id = str(analytics.app_id) if analytics is not None else None
        except Exception:
            logger.debug("failed to load analytics state for %s", record.name, exc_info=True)
        return {
            "session_id": record.session_id,
            "name": record.name,
            "analytics_app_id": analytics_app_id,
            "deployment_source": "legacy",
            "deployment_present": True,
            "url": self._url(record.host_port),
            "host_port": record.host_port,
            "app_port": record.app_port,
            "icon": record.icon,
            "open_in": record.open_in,
            "created_at": record.created_at,
            "status": record.status,
            "os_app_id": record.os_app_id,
            "os_registered": False,
        }
