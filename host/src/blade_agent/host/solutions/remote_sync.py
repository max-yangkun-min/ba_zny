"""按 ``org/name`` 从 blade_hub 下载 solution 包并落到用户态目录(阶段三)。

供 ``/open-solution?id=<org>/<name>`` 用:blade-agent 本地没有该 solution 时,凭
``X-Service-Token`` 从 blade_hub 拉 zip → 解包到 ``user_solutions_root`` → 由
``SolutionRegistry`` 热加载注册,然后建会话进对话页。

- 下载接口:``GET {registry}/api/solutions/{org}/{name}/download``(返回剥单顶层目录、
  剔敏感文件后的 zip);``X-Service-Token`` 头绕过 owner 门禁(服务间调用)。
- 解包后按 ``solution.yaml`` 的 ``id`` 注册(目录名仅占位)。
"""

from __future__ import annotations

import io
import os
import shutil
import zipfile
from pathlib import Path

import httpx

from .manifest import SolutionLoadError, load_manifest
from ..skills.registry_url import normalized_registry_url


class RemoteSolutionError(RuntimeError):
    """下载 / 解包 / 注册远端 solution 失败。"""


class RemoteSolutionManifestError(RemoteSolutionError):
    """远端 solution 包本身不合法。

    覆盖解包后的所有内容校验失败:缺 solution.yaml、solution.yaml 字段值不被支持,
    以及 solution.yaml 合法但注册时才发现的 role.yaml / ui.json 问题。这是方案包的
    内容问题,不是本服务或 blade_hub 故障,调用方应按客户端错误处理,不要计入服务端
    错误监控。
    """

    def __init__(
        self,
        reason: str,
        *,
        registry_id: str,
        field: str | None = None,
        value: object = None,
        allowed: tuple[str, ...] | None = None,
    ) -> None:
        super().__init__(f"方案包内容非法: {reason}")
        self.reason = reason
        self.registry_id = registry_id
        self.field = field
        self.value = value
        self.allowed = allowed

    @property
    def user_message(self) -> str:
        """给方案使用者看的说明。

        打开方案的人多数不是开发者,所以先说清楚"发生了什么、该找谁",
        再把字段名这类只有方案作者用得上的信息放到末尾的排查信息里。
        """
        if self.field and self.allowed:
            diagnostic = (
                f"{self.field} 的取值 {self.value!r} 不受支持,"
                f"可选值为 {'、'.join(self.allowed)}"
            )
        elif self.field:
            diagnostic = f"{self.field} 缺失或取值不合法"
        else:
            diagnostic = self.reason
        return (
            f"无法打开方案「{self.registry_id}」:这个方案包的配置不完整或不正确,暂时不能使用。"
            f"请联系方案作者更新后重新发布。(作者排查信息:{diagnostic})"
        )


def _service_token() -> str:
    # 下载 blade-hub 私有 solution 用的 service token,值与 blade-os service token 同源
    # (bh 服务端按 settings.blade_os_service_token 校验)。env 名保持历史 SKILL_REGISTRY_ /
    # BLADE_OS_ 兼容存量部署——不引入 BLADE_HUB_SERVICE_TOKEN(bh 侧并不读这个名)。
    return (
        os.environ.get("SKILL_REGISTRY_SERVICE_TOKEN")
        or os.environ.get("BLADE_OS_SERVICE_TOKEN")
        or ""
    ).strip()


def parse_registry_id(registry_id: str) -> tuple[str, str]:
    """``'blade/smart_bid'`` → ``('blade', 'smart_bid')``。"""
    parts = [p for p in (registry_id or "").strip().strip("/").split("/") if p]
    if len(parts) != 2:
        raise RemoteSolutionError(f"registry_id 必须是 'org/name': {registry_id!r}")
    for p in parts:
        if p in ("..", ".") or "\\" in p:
            raise RemoteSolutionError(f"非法 registry_id: {registry_id!r}")
    return parts[0], parts[1]


def resolve_registry_coord(
    name_or_coord: str,
    *,
    registry_url: str | None = None,
    service_token: str | None = None,
    timeout: float = 10.0,
) -> str:
    """``'org/name'`` 原样返回;只给 ``'name'`` 时到 blade_hub 列表按名反查出 ``'org/name'``。

    让旧式纯路径链接 ``/open-solution/<name>``(无 org)也能定位到 registry 仓库去下载。
    多个同名取第一个(列表已按确定序返回)。
    """
    s = (name_or_coord or "").strip().strip("/")
    if "/" in s:
        return s
    if not s:
        raise RemoteSolutionError("solution 标识为空")
    url = (registry_url or normalized_registry_url()).rstrip("/")
    if not url:
        raise RemoteSolutionError("BLADE_HUB_URL 未配置,无法按名反查")
    token = service_token if service_token is not None else _service_token()
    headers = {"X-Service-Token": token} if token else {}
    try:
        resp = httpx.get(
            f"{url}/api/solutions",
            params={"limit": 1000},
            headers=headers,
            timeout=timeout,
            trust_env=False,
        )
    except httpx.HTTPError as exc:
        raise RemoteSolutionError(f"blade_hub 不可达: {exc}") from exc
    if resp.status_code != 200:
        raise RemoteSolutionError(f"查询 solution 列表失败 {resp.status_code}")
    items = (resp.json() or {}).get("solutions", []) or []
    matches = [
        str(it.get("id", ""))
        for it in items
        if str(it.get("id", "")).rsplit("/", 1)[-1] == s
    ]
    if not matches:
        raise RemoteSolutionError(f"blade_hub 中找不到名为 {s!r} 的 solution")
    return matches[0]


def fetch_solution_archive(
    registry_url: str, org: str, name: str, *, service_token: str, timeout: float = 30.0
) -> bytes:
    """从 blade_hub 下载 solution zip(bytes)。"""
    url = f"{registry_url.rstrip('/')}/api/solutions/{org}/{name}/download"
    headers = {"X-Service-Token": service_token} if service_token else {}
    try:
        resp = httpx.get(
            url, headers=headers, timeout=timeout, trust_env=False, follow_redirects=True
        )
    except httpx.HTTPError as exc:
        raise RemoteSolutionError(f"blade_hub 不可达: {exc}") from exc
    if resp.status_code == 403:
        raise RemoteSolutionError("下载被拒(X-Service-Token 无效或缺失)")
    if resp.status_code == 404:
        raise RemoteSolutionError(f"solution 不存在: {org}/{name}")
    if resp.status_code != 200:
        raise RemoteSolutionError(f"下载失败 {resp.status_code}: {resp.text[:200]}")
    return resp.content


def _unpack_zip(data: bytes, dest: Path) -> None:
    """解 zip 到 dest:剥单顶层目录、拒 ``..``/绝对路径。"""
    try:
        zf = zipfile.ZipFile(io.BytesIO(data))
    except zipfile.BadZipFile as exc:
        raise RemoteSolutionError("下载内容不是合法 zip") from exc
    names = [n for n in zf.namelist() if not n.endswith("/")]
    tops = {n.split("/", 1)[0] for n in names if "/" in n}
    no_slash = any("/" not in n for n in names)
    top = (next(iter(tops)) + "/") if (len(tops) == 1 and not no_slash) else ""
    for info in zf.infolist():
        if info.is_dir():
            continue
        rel = info.filename[len(top):] if top and info.filename.startswith(top) else info.filename
        rel = rel.lstrip("/")
        parts = Path(rel).parts
        if not rel or any(p in ("", "..", ".") for p in parts):
            continue
        target = (dest / rel).resolve()
        if dest.resolve() not in target.parents:
            continue  # 防越界
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(zf.read(info))


def download_and_unpack(
    registry_id: str,
    *,
    user_solutions_root: Path,
    registry_url: str | None = None,
    service_token: str | None = None,
) -> str:
    """下载 ``org/name`` 的 solution 包 → 解到 ``user_solutions_root/<name>`` →
    返回其 ``solution.yaml`` 的 id(供注册后 ``get(id)`` 用)。

    调用方在此之后应执行 ``reload_solution_registry()`` 让其生效。
    """
    org, name = parse_registry_id(registry_id)
    url = (registry_url or normalized_registry_url()).rstrip("/")
    if not url:
        raise RemoteSolutionError("BLADE_HUB_URL 未配置,无法下载 solution")
    token = service_token if service_token is not None else _service_token()
    data = fetch_solution_archive(url, org, name, service_token=token)

    root = Path(user_solutions_root)
    root.mkdir(parents=True, exist_ok=True)
    dest = (root / name).resolve()
    if dest.parent != root.resolve():
        raise RemoteSolutionError(f"非法 solution name: {name!r}")
    if dest.exists():
        shutil.rmtree(dest)
    dest.mkdir(parents=True)

    _unpack_zip(data, dest)
    if not (dest / "solution.yaml").is_file():
        shutil.rmtree(dest, ignore_errors=True)
        raise RemoteSolutionManifestError(
            "下载包缺 solution.yaml", registry_id=registry_id, field="solution.yaml"
        )
    try:
        manifest = load_manifest(dest)
    except SolutionLoadError as exc:
        shutil.rmtree(dest, ignore_errors=True)
        raise RemoteSolutionManifestError(
            strip_package_path(str(exc), dest),
            registry_id=registry_id,
            field=exc.field,
            value=exc.value,
            allowed=exc.allowed,
        ) from exc
    return manifest.id


def strip_package_path(message: str, dest: Path) -> str:
    """去掉校验消息里的服务端绝对路径,只保留包内相对文件名。"""
    return message.replace(f"{dest}{os.sep}", "").replace(str(dest), "solution")
