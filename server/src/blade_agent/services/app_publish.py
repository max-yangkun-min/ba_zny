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
from blade_agent.host.deploy import DeployManager, DeployRecord
from blade_agent.host.deploy.manager import DeployStatus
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
# 只给 _build_blade_os_archive() 用,不能塞进上面共享的 FORCED_EXCLUDE_PATTERNS——
# 老版 blade deploy CLI 的 snapshot_workspace() 也复用那个常量,它是把沙盒里已经
# 装好依赖的目录直接 bind mount 进容器复用,必须保留 node_modules/.venv,这里
# 跟它是两回事。
#
# node_modules 现在不排除了:Dockerfile 现在 FROM 的是跟沙盒同一个镜像(见
# SKILL.md 的 sandbox-image 约定),沙盒里已经装好的 node_modules 直接带上去、
# Dockerfile 跳过 npm install 直接 COPY 复用——既不用联网装依赖,也更快。里面的
# pnpm 符号链接由 _iter_archive_files() 展开成普通文件,这里不用再管。
#
# .venv 还排除:沙盒里 Python 项目普遍没有装成每项目一个 venv(pip 直接装进
# 容器全局 site-packages,不是项目目录下的文件),压根捕获不到"已装好的依赖"
# 这个东西可以复用,Dockerfile 仍然要 RUN pip install 现装,.venv 目录留着也没用,
# 照样排除。
#
# deploy/*.zip 也要排除:_persist_deploy_archive() 会把每次打包的归档落一份在
# source_dir/deploy/ 下面给用户看/下载。同一个项目重新部署（这是最常见的用法,
# 改代码后重新 up 一次)时,_build_blade_os_archive() 打包扫描的还是同一个
# source_dir,上一次落盘的那份 zip 这时候已经在树里了,不排除的话会被当成普通
# 文件一起打进这一次的归档——而且是自己嵌自己:这次的归档里包含上一次的,上一次
# 的里面又包含上上次的,每 redeploy 一次都在累积,归档体积不停膨胀（实测验证过:
# 连续 3 次部署同一个项目,归档从"干净、不含 zip"变成"含 1 层嵌套"再到"含 2 层
# 嵌套",体积持续增长,不是稳定值)。
#
# pb_data/.pb 也要排除:PocketBase skill 让开发者用 `blade pocketbase start` 在
# 项目目录下起本地实例,起完就会有这两个目录,分别装运行数据(记录/上传文件/
# 本地超管凭据)和本地实例元信息。这里不读 .dockerignore ——那只影响本地手动
# docker build,deploy.sh up 走的是这条归档路径,不带这两个目录会导致运行数据、
# 备份和本地超管凭据原样打进上传给 blade-os 的归档(Codex review 在 #1642 指出的
# 真实问题:PocketBase skill 曾经写"用 .dockerignore 排除"，对这条路径完全无效)。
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
    # deploy.sh up 成功后直接打印这份响应,不等 skill 再去调一次 status,所以这里
    # 跟 get_blade_os_deploy() 一样得算出来,不然第一次部署成功那一刻自检还是会用
    # 错地址,复现这次要修的"误判失败反复重来"问题,只是触发时机从 status 挪到了 up。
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
        # 走 blade-cli 正常流程时端口早在 pick-port 那一步就是合法值，这里的
        # 校验是防调用方绕过 CLI 直接打 API、塞非法端口进来——跟 volumes/
        # container_name/network_mode 那几个字段同一类"服务端不能只信客户端"
        # 的边界，不是给正常路径挡错。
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
        # health_check_path 跟 _service_url_for() 拼 service_url 时用的是同一套
        # "补前导斜杠"规则——两处都从这个字段派生 URL（_render_meta_dict 生成
        # 健康检查目标、deploy_to_blade_os 拼 service_url），必须在唯一入口
        # （这里）统一归一化，不能各自实现一遍、算出两个不一致的路径。
        # frozen dataclass 不能直接赋值，用 object.__setattr__。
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
        # 长格式（type/source/target 分开的字段）而不是短格式字符串拼接
        # （"volume_name:path"）：短格式用冒号分隔卷名/路径/访问模式三段，
        # 挂载路径本身如果带冒号（比如 "/app/data:ro"，一个合法的绝对路径）
        # 会被 compose 解析成三段，路径和访问模式全部算错（Codex review
        # 指出的真实问题）。长格式的 target 字段是不做冒号分段的纯字符串，
        # 没有这个歧义。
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
    再退到 127.0.0.1、mess_mode 下另外判断），四轮 review 依次证明每一级
    在某种真实拓扑下都会给出一个连不通的地址：局域网探测在容器桥接网络下
    拿到的是容器自己的桥接 IP，不是宿主机地址；而"是不是在容器桥接网络
    里"这件事本身就没有办法从进程内部可靠判断——不存在一个网络自省能同时
    正确覆盖裸机、host 网络模式容器、桥接网络容器、mess_mode 多实例这几种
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
    if ":" in host:  # IPv6 字面量，urlsplit().hostname 会去掉方括号，拼回去时得补上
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


# _iter_archive_entries() 目录嵌套深度的业务层合理性上限（不是防炸栈用的，
# 见该函数文档字符串）。
_MAX_ARCHIVE_DEPTH = 200

# AI 评价总结重算的 pending 认领超过这么久没完成就当作失活(进程重启 /
# 崩在了 except 覆盖不到的地方),下次轮询允许重新认领——正常一次拉评价 +
# 调 LLM + 回写在数十秒内完成，5 分钟是留了很宽松的余量，不该被正常延迟
# 误判为失活。
_REVIEW_SUMMARY_CLAIM_STALE_SECONDS = 300.0

# Blade OS 汇报的这几种状态是"部署还在异步进行中"，不是"确认没有可用地址"——
# 这段时间 service_url 拿不到是正常的，不代表旧地址已经失效（旧部署很可能还在
# 跑、还在正常服务），跟 running-但-url-空/exited/error 这类"已确认无地址"要
# 分开处理（见 _service_url_update_kwargs）。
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
            # 因为不认识 heredoc 而误判出的虚假指令，不是真的开启符。
        value = entry["value"] or ""
        if value.lstrip().startswith("["):
            continue  # exec 形式，<< 只是字符串数据，不是 heredoc 开启符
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
            # `COPY --from=<镜像>`/`ADD --from=<镜像>` 可以直接指定一个外部
            # 镜像作为素材来源，BuildKit 会单独拉取它——这是跟 FROM 完全独立
            # 的另一条外部镜像拉取路径。
            from_match = re.search(r"--from=(\S+)", value)
            if from_match:
                _check_external_image_source(
                    reject, lineno, f"{instruction} --from",
                    from_match.group(1), arg_defaults, stage_names, sandbox_image,
                )
            continue
        if instruction == "RUN":
            # `RUN --mount=type=...,from=<镜像>,...` 同样可以指定一个外部
            # 镜像作为挂载来源——一条 RUN 可以有多个 --mount，每个里面用
            # 逗号分隔的 key=value 对，from= 是其中之一。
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
        # 只查了包含关系和排除名单，没查这个路径本身是不是真的存在、是不是
        # 目录——build_context 指到一个不存在的路径、或者指到一个普通文件时，
        # 只要 dockerfile 靠相对路径逃出 context_dir 引用到别处一个真实存在的
        # 文件，前面的校验全部能通过，但生成的 compose 文件里的 context 在
        # 归档里还是不存在，只有远程 build 时才会失败（Codex review 指出的
        # 真实问题）。
        raise PublishError(f"build_context 不存在或不是目录：{compose_params.build_context}")
    # build_context 本身命中排除名单（比如指到 .venv/）时，Dockerfile 就算另外
    # 通过了下面的存在性/排除校验（例如靠 ../Dockerfile 相对路径逃出 context_dir
    # 引用到项目根目录下的真实文件），整个 context 目录在归档里还是不存在，
    # 远程 build 一样会失败——跟 dockerfile 单独校验是同一类问题，必须一起查。
    if context_relative != "." and (
        _matches_any(context_relative, FORCED_EXCLUDE_PATTERNS)
        or _matches_any(context_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
    ):
        raise PublishError(
            f"build_context 路径命中了打包排除规则，不会被打进归档：{compose_params.build_context}",
        )
    # build_context 存在、也没命中排除名单，不代表打包时真的会走到它——
    # deploy/ 自己或 build_context 沿途某一级如果是指向项目内部另一个目录的
    # 符号链接，_iter_archive_entries 不会跟进（node_modules 之外的目录符号
    # 链接维持原来 rglob 的行为不跟进），归档里其实没有这个目录，只是恰好
    # 存在于磁盘上，远程 build 会失败（Codex review 指出的真实问题）。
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
    # 文件存在不代表真的会打进归档——下面的打包循环还会按
    # FORCED_EXCLUDE_PATTERNS/BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS 过滤一遍
    # （比如 dockerfile 指到 .venv/Dockerfile、.git/Dockerfile 这类本来就该被排除
    # 的路径）。这里必须用同一套排除名单提前判一次，不然 compose 里引用的
    # Dockerfile 在归档里其实不存在，要等 blade-os 真正 build 镜像时才会报错。
    dockerfile_relative = dockerfile_path.relative_to(root).as_posix()
    if _matches_any(dockerfile_relative, FORCED_EXCLUDE_PATTERNS) or _matches_any(
        dockerfile_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
    ):
        raise PublishError(
            f"Dockerfile 路径命中了打包排除规则，不会被打进归档：{compose_params.dockerfile}",
        )
    # dockerfile 自己的相对导航也可能独立经过一段 context_dir 之外的目录符号
    # 链接（跟 build_context 是同一类问题，分开查是因为两者的起点不一样）。
    if not _path_reachable_in_archive(root, context_dir, compose_params.dockerfile):
        raise PublishError(
            f"dockerfile 路径经过了一个不会被打包的目录符号链接：{compose_params.dockerfile}",
        )
    _validate_dockerfile_base_image(dockerfile_path)
    meta_written = False
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for path, relative in _iter_archive_entries(root, "", root=root):
            if isinstance(path, bytes):
                # 合成内容(目前只有 .bin/* shim,见 _iter_archive_entries)：没有对应的
                # 真实磁盘文件,没有"套壳绕过排除名单"这个风险(不是在读任何真实文件的
                # 字节),只按 relative 查排除名单就够。
                if _matches_any(relative, FORCED_EXCLUDE_PATTERNS) or _matches_any(
                    relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS
                ):
                    continue
                info = zipfile.ZipInfo(f"app/{relative}")
                info.external_attr = 0o755 << 16
                zf.writestr(info, path)
                continue
            # 跟进符号链接之后，归档里的路径(relative，符号链接自己的位置)跟这个
            # 文件真实在项目里的位置(real_relative，比如 .git/config 被一个
            # node_modules 下、本身没越界(还在项目目录树内)的符号链接引用到)
            # 可能对不上——排除规则(.git、.home 这类)两边都要查，只查
            # relative 的话，一个 node_modules/leak -> ../.home 就能让 .home
            # 底下的东西套上 node_modules/leak/... 这层"马甲"绕过排除名单混进
            # 归档（实测：Codex review 指出的真实绕过路径）。
            real_relative = path.relative_to(root).as_posix()
            if (
                _matches_any(relative, FORCED_EXCLUDE_PATTERNS)
                or _matches_any(relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
                or _matches_any(real_relative, FORCED_EXCLUDE_PATTERNS)
                or _matches_any(real_relative, BLADE_OS_ARCHIVE_EXTRA_EXCLUDE_PATTERNS)
            ):
                continue
            if relative == compose_relative:
                # 磁盘上这份手写/遗留的 compose 文件不采信，跳过，循环结束后
                # 统一写生成版本（见下面 zf.writestr(compose_relative, ...)）。
                continue
            if relative == meta_relative:
                # meta.yaml 同理不采信磁盘内容，身份字段（managed_service_name/
                # public_url/service_url）现算现写，跟 compose 是同一套原则。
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
            # 项目源目录里原本就没有 deploy/meta.yaml（比如全新起步骨架）——
            # 直接写生成的默认内容。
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
    # 栈帧 = (这一层目录内容的迭代器, 这一层的归档路径前缀, 走到这一层的真实目录链路)。
    # 用迭代器而不是先物化成 list 再用下标游走，是让"处理完这一层的一个条目就可能
    # 往栈里压新一层、下次循环先处理最新压进去的那层"这套"深度优先"顺序，跟原来
    # 递归版本的遍历顺序完全一致——等价于手动维护调用栈，只是不占用 Python 自己
    # 的调用栈。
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
                # 悬空符号链接（比如切 hoisted 之后 pnpm 没能正确清理旧链接，目标已经不
                # 在了——workspace 项目实测踩过）：is_dir() 对悬空链接恒为 False，不会走
                # 进下面 is_dir() 那支，必须单独先判掉，不然会原样落到"当文件处理"、
                # zf.write() 对着一个不存在的路径 stat 报 FileNotFoundError 崩掉。
                if "node_modules" in entry.parts:
                    raise PublishError(f"{rel} 是指向不存在路径的符号链接，归档不完整")
                continue  # node_modules 之外的悬空链接：忽略，原来 rglob 也拿不到内容
            if entry.is_symlink():
                target = entry.resolve()
                escapes_root = target != root and root not in target.parents
                if target.is_dir():
                    if "node_modules" not in entry.parts:
                        # node_modules 之外的目录符号链接：维持原来 rglob 的行为不跟进
                        # （不跟进本身就是安全的，不需要额外校验；避免误跟进带来循环
                        # 引用风险，这次修复范围只在 node_modules）。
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
                # 文件符号链接：不管在不在 node_modules 下都要校验——下面会落到普通
                # 文件分支用 zf.write() 打包，zf.write() 对符号链接是自动解引用取
                # 目标文件的真实内容，越界的话就是把项目目录之外的文件（比如
                # /etc/passwd）内容冒充成"项目自己的文件"打进归档，是跟目录符号
                # 链接同一类的服务端任意文件读取风险，不能只挡目录不挡文件。
                if escapes_root:
                    raise PublishError(f"{rel} 是指向项目目录之外的符号链接（{target}），拒绝打包")
                if entry.parent.name == ".bin" and "node_modules" in entry.parts:
                    # npm/yarn 的 .bin/<工具> 惯例：抄字节内容会让脚本内部按自己相对位置
                    # 找同包其他文件的 import/require 全部指错（见 _bin_shim 文档字符串，
                    # 实测复现过）。目标文件本身仍然会通过正常的目录递归各自打进归档，
                    # 这里只是不能让 .bin/<工具> 这个位置也变成一份错位的字节拷贝。
                    yield _bin_shim(os.readlink(entry)), rel
                    continue
                # yield target（真实文件）不是 entry（符号链接自己）：调用方靠
                # path.relative_to(root) 算真实路径去过排除名单（.git/.home 这类）——
                # 传 entry 的话算出来的还是符号链接自己的位置，目标即使是 .home/token
                # 这类本该排除的文件也会被放过（实测踩过：这条修复之前，跟"目录符号
                # 链接跟着套壳绕过排除名单"是同一类问题，只是文件符号链接这边直接漏
                # 检了）。zf.write() 对 target 和 entry 读到的字节内容完全一样，换成
                # target 不影响归档内容，只是让排除名单查得到真实位置。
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
                # 路径长到 stat 都做不了：等价于病态嵌套，按"嵌套过深"拒绝，
                # 而不是让 OSError 冒泡崩掉整个打包。
                raise PublishError(
                    f"{rel} 目录嵌套过深（路径长度超出系统上限），拒绝打包"
                ) from exc
            raise


# 市场条目对外只暴露白名单字段。service token 在 blade-os 侧视同 admin，
# 上游会返回 removed_reason（治理信息）和恒为 false 的 installed/is_owner
# （服务身份没有"我"），这些透传出去要么泄露要么误导，一律裁掉。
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


def cleanup_release_versions(session_release_root: Path, keep_dir: Path) -> None:
    if not session_release_root.is_dir():
        return
    keep_resolved = keep_dir.resolve()
    for child in session_release_root.iterdir():
        if child.name.startswith("."):
            shutil.rmtree(child, ignore_errors=True)
            continue
        if child.resolve() == keep_resolved:
            continue
        if child.is_dir():
            shutil.rmtree(child)


class PublishService:
    def __init__(
        self,
        *,
        engine: Any,
        deploy_manager: DeployManager,
        blade_os_client: BladeOsClient | None = None,
        agent_board_store: AgentBoardStore | None = None,
        public_host: str = "{HOST}",
        reconcile_grace_seconds: float = 300.0,
    ) -> None:
        self._engine = engine
        self._deploy_manager = deploy_manager
        self._blade_os_client = blade_os_client or BladeOsClient()
        # 把 session_id 反查成软件工厂"项目"id：部署身份判定（唯一性）与在线状态
        # 打标都靠它——deploy_to_blade_os/get_blade_os_deploy 等经 _require_project_id
        # 强制要求解出结果，查不到就中止；这里不传（None）只影响这些能力，不影响
        # 部署本身的其它环节。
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
        # 评价总结重算是 fire-and-forget 的 detached task(_maybe_trigger_
        # review_summary_regen 里 asyncio.create_task 完就不再理会返回值)——
        # asyncio 文档明确警告过这个模式:事件循环只对正在跑的 task 持有弱
        # 引用,调用方自己不留一个强引用的话,GC 完全可能在 task 挂起等
        # await(拉评价/调 LLM/PATCH 期间)时把它回收掉,任务半途消失、
        # except 分支不会跑、release_market_version_claim 也不会被调用,
        # 认领会一直卡到 5 分钟过期——而部署流程通常看到 running 就不再
        # 轮询了,可能永远没有下一次触发去补上。这个集合就是那个强引用,
        # 配合 add_done_callback 在任务结束时自己从集合里摘除,不需要
        # 手动管理生命周期。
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
        async with self._sync_lock:
            record = await self._require_owned_deploy(session_id, user_id, app_name=app_name)
            os_app_id = record.os_app_id
            await self._deploy_manager.undeploy(session_id, app_name=app_name)
            self._invalidate_deploy_cache()
            os_registered = False
            if os_app_id and self._blade_os_client.is_configured():
                delete_result = await self._blade_os_client.delete(os_app_id, username=username)
                os_registered = not delete_result.ok
            return {"ok": True, "os_app_id": os_app_id or "", "os_registered": os_registered}

    # ------------------------------------------------------------------
    # 软件工厂 → blade-os 的 compose 部署(deploy skill 打包上传这条新路径)。
    # 沙盒容器里从不持有 BLADE_OS_SERVICE_TOKEN，这里是唯一持有它、代为转发的地方。
    # ------------------------------------------------------------------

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
            # 落库时记的 owner_id 跟当前请求的 owner_id 对不上(比如账号身份
            # 解析前后不一致)。外部表现是"公网地址一直算不出来、只能回退到
            # 裸端口的 service_url"，跟"这台环境没配域名"长得一模一样，不加
            # 日志的话没法区分——这里只加可见性，不改变现有回退行为。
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
        # 临时排查日志:确认 deploy 时提交的 icon_name 是不是 search-icons
        # 返回过的候选之一(跟 search_deploy_to_os_icons 的日志一起看)。
        logger.info(
            "deploy_to_blade_os icon submitted: session_id=%s icon_name=%r icon_background=%r",
            session_id, icon_name, icon_background,
        )
        self._require_owned_session(session_id, user_id)
        if not self._blade_os_client.is_configured():
            raise PublishError("blade-os 未配置，无法部署")
        project = self._require_project(session_id)
        project_id = project.id
        # app_name 恒等于软件工厂项目自己的名字,不采信调用方传的值(不参与
        # 身份判定,身份只认 project_id;也不做"没传才兜底"的条件分支)——不然
        # agent 传了个跟项目名不一样的值,展示名字/访问统计就会跟用户自己给
        # 项目起的名字对不上,这正是要避免的问题。想要一个跟项目名不同的展示
        # 名字,用 title 参数,那才是"自定义展示名"的专用通道。
        app_name = project.name
        source_dir = self._resolve_deploy_source_dir(
            session_id,
            user_id,
            app_dir=app_dir,
            working_dir=working_dir,
        )

        # 先查 blade-os 上这个 project_id 有没有已存在的行——不是单纯为了在
        # 打包上传(可能耗时)之前确认可达,更重要的是:查到了就必须复用那一行
        # 现有的 name。历史遗留行(旧版按 session_id/app_name 拼的 name,后来
        # 靠回填脚本或自愈逻辑补上了 project_id)的 name 跟"新算出来的确定性
        # name"并不相等,blade-os 自己的幂等只认 (kind, name)——如果这里无脑
        # 改用新算出来的 name 上传,幂等对不上旧行,会在这次重新部署里凭空
        # 多出一份重复记录(Codex review #1729 抓到的真问题,复现的正是这次
        # 要修的生产 bug 本身)。查询失败(网络/blade-os 异常)时直接中止,
        # 不能静默当成"没有"去创建。
        lookup = await self._lookup_blade_os_by_project(project_id)
        if not lookup.ok and lookup.state != "not_found":
            self._raise_for_lookup_failure(lookup)
        existing_name = (
            lookup.data.get("name") if lookup.ok and isinstance(lookup.data, dict) else None
        )
        # 复用已有部署时，name（身份键）本来就已经忽略这次调用的 url_name、固定沿用
        # existing_name 了（identity 定了就不能靠 url_name 改名）——public_label 也必须
        # 跟着从 existing_name 反推，不能只看这次调用传没传 url_name。否则首次部署传了
        # --url-name、后面重新部署没再传（比如 agent 没记得带），name 正确沿用旧的，
        # 但这次算出的 public_label 会是空的，拼出一个没有短名前缀的地址写进归档，跟
        # get_blade_os_deploy() 从 existing_name 反推出来的地址对不上，两边显示不一致。
        if isinstance(existing_name, str) and existing_name:
            name = existing_name
            public_label = self._published_url_label_from_deploy_name(project_id, name)
        else:
            name = self._blade_os_deploy_name(project_id, url_name)
            public_label = self._published_url_label(url_name)

        # 域名模式下的对外访问地址（external_url，靠 short_id 才能算）要写进归档里
        # 的 public_url 字段，一起交给 blade-os——blade-os 自己不知道 short_id 是
        # 什么，算不出这个地址，只能靠这里算好、随包带过去（否则 blade-os 的服务
        # 管理页面只能拿 service_url 硬替换主机名，拼出裸端口地址，见 blade-os
        # issue #181）。但 short_id 要靠 ensure_app() 分配，这一步会先落一条分析
        # 记录——不能在归档校验（_build_blade_os_archive 的符号链接越界/嵌套过深
        # 检查）通过之前就落库，那样校验失败时会留下一条指向从未真正部署成功的
        # 孤儿记录（list_apps() 会把它当正常应用列出来）。所以顺序是：先不带
        # public_url 打包一次（这一步顺带完成了全部校验），校验通过后再分配
        # short_id、算出 external_url，最后把它补丁进已经打好的归档里，不用
        # 重新扫一遍整个目录树。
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
            existing_analytics = analytics_store.get_by_service_key(name, user_id)
            analytics_was_enabled = bool(
                existing_analytics is not None and existing_analytics.enabled is True
            )
            # host_port 是调用方（blade-cli）直接给的结构化值，不用读盘解析
            # compose 文件——唯一支持的流程本来就没有磁盘文件可读。固定用根
            # 路径，不拿 health_check_path 拼进来（health_check_path 只是
            # 探活用的，跟应用 UI 入口路径没有必然关系，见 _service_url_for
            # 文档字符串）。
            computed_service_url = _service_url_for("http", compose_params.host_port)
            archive = await asyncio.to_thread(
                _build_blade_os_archive,
                source_dir,
                managed_service_name=name,
                service_url=computed_service_url,
                compose_params=compose_params,
            )
            domain_mode = app_domain.app_domain() is not None
            # short_id 的分配不能只挂在"有没有配访问统计上报端点"（public_api_url）
            # 这一个条件上：域名模式（public_url）和访问统计是两件独立的事，只配了
            # 域名、没配统计端点时也需要 short_id 才能算出 public_url——之前只挂在
            # public_api_url 下，这种组合会静默打包出一份没有 public_url 的归档，
            # 表现是"这次部署看起来正常，但 blade-os 没收到域名地址"，没有任何报错。
            if public_api_url or domain_mode:
                prepared_app_id = analytics_store.ensure_app(
                    service_key=name,
                    owner_id=user_id,
                    name=title or app_name,
                    app_name=app_name,
                    session_id=session_id,
                    enabled=analytics_was_enabled,
                )
                analytics_app_id = prepared_app_id
                external_url = self._published_external_url(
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
            # 打包校验（_build_blade_os_archive）抛出的都是具体、可操作的错误
            # （缺 deploy/docker-compose.yaml、符号链接越界、嵌套过深……），原样
            # 透传，不要被下面这个笼统的 except 重新包成"访问统计准备失败"——
            # 那会把用户导向错误的排查方向。
            raise
        except PermissionError:
            # 同一个 owner 不匹配的问题在这里也会先于 _published_external_url()
            # 被触发（get_by_service_key 落库时的 owner_id 跟当前请求对不上），
            # 不单独记录的话，这次部署直接失败，报的还是笼统的"访问统计准备失败"，
            # 看不出跟 external_url 算不出来是同一个根因。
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
        # 用 name(blade-os 身份键,不随项目改名而变)而不是 app_name 算落盘路径——
        # app_name 恒等于项目名,项目改名后 app_name 跟着变,用它算路径会导致
        # 每次改名+重新部署都在 deploy/ 目录下留一份指向旧名字的孤儿 zip,越攒
        # 越多。name 是这个项目在 blade-os 上恒定的身份键,不会因为改名而变。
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
        # service_url 传给 ensure_app 时要分情况，不能一律传 data 里的值，也不能
        # 一律不传：
        # - 上传响应已经带了 fresh_service_url（blade-os 自己算的地址，不一定跟
        #   computed_service_url 走同一套机制——它可能是 blade-os 自己的域名/网关
        #   算出来的），不管 computed_service_url 是不是 None，都优先用这个新值
        #   （Codex review 指出的真实问题：之前 computed_service_url 是 None 时
        #   直接传 None 清空，完全没看响应里其实已经有一个可用地址，短链代理在
        #   这段时间会变成 502，明明部署已经成功）。
        # - 响应没带地址、但本地已有的 stored_service_url 端口跟本次 host_port
        #   一致，说明部署还在异步构建/启动，这种情况不传这个参数（ensure_app
        #   保持原值不动），等状态轮询（update_deployment_state）拿到确切结果
        #   后再决定，不能这里就当成"没有地址"提前清掉。
        # - 响应没带地址、且本地没有地址（首次部署）或者已有地址指向的是**别的
        #   端口**（换端口重新部署），就用 computed_service_url 覆盖。首次部署
        #   什么都不写的话，整个异步构建窗口里 analytics 行都是空地址，域名访问
        #   全程 502；换了端口还保留旧值则更糟——旧端口可能已经被回收甚至重新
        #   分配给别的服务，代理会把用户转发到另一个应用上去。判据是端口而不是
        #   "有没有 stored"：computed_service_url 用的就是本次部署的 host_port，
        #   端口一致时新旧值指向同一个落点，没有覆盖的必要。
        #
        # 原先这里还有一条"computed_service_url 是 None 就显式清空"的分支：
        # _service_url_for() 现在总能算出地址（主机名缺失时退 loopback，见该
        # 函数文档字符串），"blade-agent 自己算不出地址"这个分类不再存在，
        # 分支已不可达，删掉而不是留着装样子。
        service_url_kwargs: dict[str, str | None] = {}
        fresh_service_url = str(data.get("service_url") or "")
        stored_port = _port_from_service_url(stored_service_url)
        if fresh_service_url:
            service_url_kwargs["service_url"] = fresh_service_url
        elif stored_port != compose_params.host_port:
            service_url_kwargs["service_url"] = computed_service_url
        try:
            if analytics_app_id and analytics_store is not None:
                analytics_store.ensure_app(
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
                analytics_store.ensure_app(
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
            external_url=self._published_external_url(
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
        app = analytics_store.get_app_by_short_id(short_id)
        if app is not None:
            return app
        record_getter = getattr(analytics_store, "get_app_record_by_short_id", None)
        record = record_getter(short_id) if callable(record_getter) else None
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
            analytics_store.update_deployment_state(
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
        return analytics_store.get_app_by_short_id(short_id)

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
        self._require_owned_session(session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        self._maybe_trigger_review_summary_regen(session_id, row)
        external_url: str | None = None
        if app_domain.published_app_domain() is not None:
            try:
                from blade_agent.server.deps import get_analytics_store

                project_id = self._require_project_id(session_id)
                row_name = row.get("name")
                deploy_name = row_name if isinstance(row_name, str) and row_name else self._blade_os_deploy_name(project_id)
                analytics_store = get_analytics_store()
                analytics_store.update_deployment_state(
                    service_key=deploy_name,
                    owner_id=user_id,
                    deployment_id=str(row.get("id") or "") or None,
                    status=str(row.get("status") or ""),
                    **_service_url_update_kwargs(
                        status=str(row.get("status") or ""),
                        service_url=str(row.get("service_url") or ""),
                    ),
                )
                external_url = self._published_external_url(
                    analytics_store,
                    deploy_name,
                    self._published_url_label_from_deploy_name(project_id, deploy_name),
                    user_id,
                )
            except PermissionError:
                # update_deployment_state() 落库时的 owner_id 跟当前请求对不上，
                # 也会先于 _published_external_url() 被触发，是同一个根因——这里
                # 是轮询状态的接口，不单独记录的话每次轮询都会静默吞掉，完全看
                # 不到任何日志。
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

    def _maybe_trigger_review_summary_regen(self, session_id: str, row: dict[str, Any]) -> None:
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
          cluster_mode 下同一个 project 可能有多个协作者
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
        project_id = self._require_project_id(session_id)
        token = self._agent_board_store.try_claim_market_version(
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
            if not store.is_market_version_still_claimed(project_id, listing_id, version, token):
                # 排队等锁的这段时间里,版本号更大的任务已经抢先拿到锁、
                # 写完并 complete 了——这份结果过期了,不回写、不动
                # marker,让胜出的那个版本的结果留着。
                return
            write_result = await self._blade_os_client.update_review_summary(
                listing_id, ai_review_summary=summary,
            )
            if not write_result.ok:
                logger.warning(
                    "review summary regen: 回写失败 listing_id=%s reason=%s",
                    listing_id, write_result.reason,
                )
                store.release_market_version_claim(project_id, listing_id, version, token)
                return
            store.complete_market_version(project_id, listing_id, version, token)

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
                    store.release_market_version_claim(project_id, listing_id, version, token)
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
                    store.release_market_version_claim(project_id, listing_id, version, token)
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
                store.release_market_version_claim(project_id, listing_id, version, token)

    async def get_blade_os_deploy_logs(
        self, *, session_id: str, user_id: str, tail: int = 200,
    ) -> dict[str, Any]:
        self._require_owned_session(session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        result = await self._blade_os_client.get_deployment_logs(row["id"], tail=max(1, min(tail, 10000)))
        if not result.ok:
            raise PublishError(f"获取日志失败：{result.reason}")
        return result.data if isinstance(result.data, dict) else {}

    async def blade_os_deploy_action(
        self, *, session_id: str, user_id: str, action: str, username: str | None = None,
    ) -> dict[str, Any]:
        self._require_owned_session(session_id, user_id)
        project_id = self._require_project_id(session_id)
        lookup = await self._lookup_blade_os_by_project(project_id)
        if not lookup.ok:
            if action != "delete" or lookup.state != "not_found":
                self._raise_for_lookup_failure(lookup)
            # A previous delete may have removed the remote service before the
            # local analytics disable committed. Make confirmed not-found
            # delete retries repair it without masking transient OS failures.
            deploy_name = self._blade_os_deploy_name(project_id)
            try:
                from blade_agent.server.deps import get_analytics_store

                analytics_store = get_analytics_store()
                snapshot = analytics_store.get_by_service_key(deploy_name, user_id)
                if snapshot is None:
                    return {"ok": True}
                confirm = await self._lookup_blade_os_by_project(project_id)
                if confirm.ok:
                    raise PublishError("应用部署状态已变化，请刷新后重试")
                if confirm.state != "not_found":
                    self._raise_for_lookup_failure(confirm)
                marked = analytics_store.mark_deleted_if_unchanged(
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

                delete_snapshot = get_analytics_store().get_by_service_key(
                    deploy_name, user_id
                )
            except Exception as exc:
                raise PublishError("访问统计状态读取失败，未执行拆除，请重试") from exc
        # stop/delete 会触发 blade-os 的市场安装门禁(有其他用户经市场安装时拦截,
        # spec 260723 v4.1)——之前这里不带 username,blade-os 那边把"没带真人身份
        # 的 service token 调用"当成 admin 级别直接放行,等于门禁对所有走软件工厂
        # 的停用/拆除形同虚设,不管有没有别人装(实测复现过:demo 部署的应用被
        # superadmin 装了,agent 一样能把它停用成功)。start/retry 不触发这道门禁,
        # 不需要身份。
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
                    marked = analytics_store.mark_deleted_if_unchanged(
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
        # 临时排查日志:同 deploy_to_blade_os,确认 change-icon 提交的 icon_name
        # 是不是 search-icons 返回过的候选之一。
        logger.info(
            "change_blade_os_icon icon submitted: session_id=%s icon_name=%r icon_background=%r",
            session_id, icon_name, icon_background,
        )
        self._require_owned_session(session_id, user_id)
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

    # ------------------------------------------------------------------
    # 应用市场(market)——软件工厂对话式发布(spec 260723 v4)。跟上面
    # deploy_to_blade_os(把服务"上线",有一个可访问的地址)是两个不同的动作:
    # 这里管的是把已经上线的服务额外发布到市场,让其他用户能发现、安装它——
    # 必须先上线成功才有服务记录可供发布,市场条目挂在这条服务记录上。
    # ------------------------------------------------------------------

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
        # service token 在 blade-os 侧视同 admin，详情接口对任何状态的条目都放行。
        # 列表侧只给 published，这里必须补同样的闸——否则治理下架的应用仍能被
        # 记住 id 的用户打开。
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
        self._require_owned_session(session_id, user_id)
        row = await self._find_blade_os_deploy_or_error(session_id)
        # 市场条目展示名恒等于服务本身的 title,不采信调用方传的值——服务
        # 管理页面和应用市场页面看到的必须是同一个名字,不然应用一多根本对不上
        # 是同一个东西(实测踩过:agent 单独用 publish.sh --name 起了个不一样的
        # 市场展示名,服务管理页面还是旧名字,两边看着像是两个不相关的应用)。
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
        self._require_owned_session(session_id, user_id)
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
        self._require_owned_session(session_id, user_id)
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
        self._require_owned_session(session_id, user_id)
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
        # ComposeDriver.validate_spec 要求 solution_id 形如 "org/name"(必须带 "/"),
        # 前面加 "app/" 满足这个格式。service identity 继续显式带 app- 前缀,
        # 对外 URL 则只在用户提供 url_name 时使用装饰名;默认直接用 short_id。
        # 恒用 project_id 拼身份键,不掺 app_name——一个软件工厂项目在产品设计上
        # 就只对应一个应用(新应用必须开新会话/新项目,不存在"同一个项目部署
        # 多个不同应用"这个场景),app_name 是 agent 部署那一刻现场起的展示性
        # 字符串,换会话/换措辞都可能不一致,掺进身份判定反而会重新引入"识别
        # 不稳定"的问题——这正是这次要修的 bug 本身。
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
        project_id = self._require_project_id(session_id)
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

            analytics_apps = get_analytics_store().list_owned_apps(user_id)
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
                        get_analytics_store().update_deployment_state(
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
                        # A managed deployment supersedes a legacy record with
                        # the same business identity, including lifecycle actions.
                        item.clear()
                        item.update(managed_item)
                    continue
                if item is None:
                    # 从没被 blade-os 确认过部署成功——只有真正上传成功后的记账调用
                    # 才会写 deployment_id，deploy_to_blade_os() 打包前的"预留"调用
                    # 从不写。首次发布上传失败（或归档校验失败）会留下这么一条记录
                    # （short_id 已经分配、但从未真正上传成功），不该被下面这段逻辑
                    # 当成"曾经部署过、现在下线了"渲染成一个幽灵应用给用户看——用户
                    # 视角里这根本不是一个存在过的应用。不清理这条记录本身无害：
                    # 同一个 service_key 下次重新发布会直接复用它（ensure_app() 的
                    # create-or-update 语义），不会越攒越多。
                    #
                    # 但必须同时满足"确认查过 blade-os 最新状态、它也确实不认识这个
                    # 服务"（managed_refresh_succeeded）才能这样判断：上传其实成功了、
                    # 只是本地记账那一步（写 deployment_id）异常或进程重启没跑完，这种
                    # 情况下服务在 blade-os 那边是真实存在的，如果这次 list_apps() 恰好
                    # 又连不上 blade-os 确认实时状态（managed_refresh_succeeded 为
                    # False），不能猜它是孤儿——那样会把一个真实应用当幽灵藏起来，
                    # 比原来"退回本地缓存数据展示"的兜底行为更差。
                    if not analytics.get("deployment_id") and managed_refresh_succeeded:
                        continue
                    if managed_refresh_succeeded and analytics.get("status") != "deleted":
                        try:
                            marked = get_analytics_store().mark_deleted_if_unchanged(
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
            records = await self._deploy_manager.list_deploys()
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
        await self._require_owned_deploy(session_id, user_id, app_name=app_name)
        tail = max(1, min(tail, 10000))
        logs = await self._deploy_manager.get_logs(session_id, app_name=app_name, tail=tail)
        if logs is None:
            raise PublishError("应用尚未发布")
        return {
            "session_id": logs.session_id,
            "name": logs.name,
            "status": logs.status,
            "tail": logs.tail,
            "lines": logs.lines,
        }

    async def reconcile(self) -> None:
        if not self._blade_os_client.is_configured():
            return
        async with self._sync_lock:
            alive = await self._deploy_manager.list_all_os_app_ids()
            registered = {
                app_id
                for app_id in await self._blade_os_client.list_blade_app_ids()
                if app_id.startswith("blade-app-")
            }

            # 重试注册：已部署但未在 blade-os 注册的应用
            unregistered = alive - registered
            if unregistered:
                all_records = await self._deploy_manager.list_deploys()
                for record in all_records:
                    if record.os_app_id not in unregistered:
                        continue
                    # 必须带 username:blade-os 据此把 app 归到属主名下。缺了它,
                    # service-token 安装会落成 owner 为空的全局 app,泄漏到**所有**
                    # 用户桌面。旧容器无 username label 时跳过补登记(等重新发布补齐),
                    # 绝不无归属地安装。
                    if not record.username:
                        logger.warning(
                            "reconcile: skip app %s without owner username; redeploy to register",
                            record.os_app_id,
                        )
                        continue
                    result = await self._blade_os_client.install(
                        os_app_id=record.os_app_id,
                        title=record.name,
                        icon=record.icon,
                        external_url=self._url(record.host_port),
                        open_in=record.open_in,
                        username=record.username,
                    )
                    if result.ok:
                        registered.add(record.os_app_id)
                        logger.info(
                            "reconcile: registered app %s to Blade OS",
                            record.os_app_id,
                        )

            # 清理孤儿：在 blade-os 注册但容器已不存在的应用
            now = time.time()
            orphan_ids = registered - alive
            for app_id in list(self._orphan_first_seen):
                if app_id not in orphan_ids:
                    self._orphan_first_seen.pop(app_id, None)
            for app_id in orphan_ids:
                first_seen = self._orphan_first_seen.setdefault(app_id, now)
                if now - first_seen < self._reconcile_grace_seconds:
                    continue
                result = await self._blade_os_client.delete(app_id)
                if result.ok:
                    self._orphan_first_seen.pop(app_id, None)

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

    def _owned_workspace(self, session_id: str, user_id: str) -> Path:
        self._require_owned_session(session_id, user_id)
        return self._engine.session_manager.sandbox_workspace_for_session(session_id)

    def _resolve_app_dir(self, session_id: str, user_id: str, app_dir: str) -> Path:
        """Resolve a container-absolute app_dir (e.g. /root/my-app) to host path."""
        resolved = self._resolve_root_dir(session_id, user_id, app_dir)
        if not (resolved / MANIFEST_FILE).is_file():
            raise PublishError(f"app_dir 中未找到 {MANIFEST_FILE}：{app_dir}")
        return resolved

    def _resolve_root_dir(self, session_id: str, user_id: str, app_dir: str) -> Path:
        """跟 ``_resolve_app_dir`` 共享的路径解析部分,不要求 ``blade-app.yaml`` 存在——
        blade-os 部署这条路径认的是 ``deploy/`` 目录,不是旧的单容器清单。"""
        if not app_dir.startswith("/root/"):
            raise PublishError("app_dir 必须是 /root/ 下的绝对路径")
        rel_path = Path(app_dir[len("/root/"):])
        parts = list(rel_path.parts)
        if not parts or any(p in ("..", "") for p in parts):
            raise PublishError("app_dir 路径无效")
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
        record = await self._deploy_manager.get_deploy(session_id, app_name=app_name)
        if record is None:
            raise PublishError("应用尚未发布")
        if record.user_id != user_id:
            raise PublishError("无权管理该应用")
        return record

    def _url(self, host_port: int) -> str:
        return f"http://{self._public_host}:{host_port}"

    def _publish_result(
        self,
        record: DeployRecord,
        *,
        registered: bool,
        reason: str,
    ) -> PublishResult:
        return PublishResult(
            session_id=record.session_id,
            app_name=record.name,
            url=self._url(record.host_port),
            host_port=record.host_port,
            status=record.status,
            os_registered=registered,
            is_redeploy=record.is_redeploy,
            os_reason=reason,
        )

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
                str(managed.get("service_url") or "") if deployment_present else ""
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

            # 老版 blade deploy(legacy,已废弃)按 session_id 拼身份,不是这次改的
            # project_id 判定路径——这里直接复刻旧公式对旧记录查 analytics,不能
            # 借用 _blade_os_deploy_name(现在只接受 project_id)。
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
