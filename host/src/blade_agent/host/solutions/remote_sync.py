"""按 ``org/name`` 从 Blade Hub 下载当次请求使用的 Solution 包。

供新会话和 ``/open-solution?id=<org>/<name>`` 使用：凭 ``X-Service-Token``
从 blade_hub 拉取最新 zip → 解包到调用方提供的临时目录 → 加载后绑定到会话。
调用方不得因本地已有同名目录而跳过下载，也不得把下载结果注册成 BA 全局来源。

- 下载接口:``GET {registry}/api/solutions/{org}/{name}/download``(返回剥单顶层目录、
  剔敏感文件后的 zip);``X-Service-Token`` 头绕过 owner 门禁(服务间调用)。
- 解包后按 ``solution.yaml`` 的 ``id`` 注册(目录名仅占位)。
"""

from __future__ import annotations

import io
import os
import shutil
import tempfile
import zipfile
from pathlib import Path
from urllib.parse import quote

import httpx

from .manifest import SolutionLoadError, load_manifest
from .ref import (
    HubSolutionRef,
    SolutionRefError,
    hub_solution_ref_from_id,
    solution_ref_manifest_id,
)
from ..skills.registry_url import normalized_registry_url


class RemoteSolutionError(RuntimeError):
    """下载 / 解包 / 注册远端 solution 失败。"""


class SolutionNotVisibleError(RemoteSolutionError):
    """当前用户在 Blade Hub 上看不到这个 Solution（不存在或无权读取，不区分）。"""


class InvalidSolutionRefError(RemoteSolutionError):
    """调用方提供的正式 Solution 引用不完整或有歧义。"""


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


def resolve_registry_coord(
    name_or_coord: str,
    *,
    registry_url: str | None = None,
    service_token: str | None = None,
    timeout: float = 10.0,
) -> str:
    """Validate and normalize an already complete Hub ``org/name`` coordinate."""
    del registry_url, service_token, timeout
    try:
        return solution_ref_manifest_id(hub_solution_ref_from_id(name_or_coord))
    except SolutionRefError as exc:
        raise InvalidSolutionRefError(str(exc)) from exc


def fetch_solution_archive(
    registry_url: str, org: str, name: str, *, service_token: str, timeout: float = 30.0
) -> bytes:
    """从 blade_hub 下载 solution zip(bytes)。"""
    url = f"{registry_url.rstrip('/')}/api/solutions/{org}/{name}/download"
    headers = {"Cache-Control": "no-cache", "Pragma": "no-cache"}
    if service_token:
        headers["X-Service-Token"] = service_token
    try:
        resp = httpx.get(
            url,
            headers=headers,
            timeout=timeout,
            trust_env=False,
            follow_redirects=True,
        )
    except httpx.HTTPError as exc:
        raise RemoteSolutionError("无法连接 Blade Hub") from exc
    if resp.status_code == 403:
        raise RemoteSolutionError("下载被拒(X-Service-Token 无效或缺失)")
    if resp.status_code == 404:
        raise RemoteSolutionError(f"找不到 Solution：{org}/{name}")
    if resp.status_code != 200:
        raise RemoteSolutionError(f"下载 Solution 失败（HTTP {resp.status_code}）")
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


def ensure_solution_visible(
    registry_url: str,
    org: str,
    name: str,
    *,
    viewer_token: str | None,
    timeout: float = 15.0,
) -> None:
    """确认当前用户在 Hub 上看得到 ``org/name``，看不到就抛 SolutionNotVisibleError。

    下载归档走服务令牌（Hub 只给 owner 开下载口），服务令牌能读任意私有方案，
    所以必须先用用户自己的凭证确认可见：
    ① 详情能读到——自己的、所在组织的、预置的；
    ② 否则在用户可见的列表里——Hub 的「已上线方案」对所有登录用户可见，但用户 PAT
       读不到别人 namespace 的仓库，只有列表接口把它们并进来。
    Hub 不可达等非权限错误照常报错，不能当成「可见」放行。
    """
    base = registry_url.rstrip("/")
    headers = {"Authorization": f"Bearer {viewer_token}"} if viewer_token else {}
    try:
        detail = httpx.get(
            f"{base}/api/solutions/{quote(org, safe='')}/{quote(name, safe='')}",
            headers=headers,
            timeout=timeout,
            trust_env=False,
        )
    except httpx.HTTPError as exc:
        raise RemoteSolutionError("无法连接 Blade Hub") from exc
    if detail.status_code == 200:
        return
    if detail.status_code not in (401, 403, 404):
        raise RemoteSolutionError(f"查询 Solution 失败（HTTP {detail.status_code}）")
    if not viewer_token:
        raise SolutionNotVisibleError(f"找不到 Solution：{org}/{name}")
    # ponytail: 已上线方案只能从全量列表里认；列表每项要读 solution.yaml，方案多了会慢，
    # 届时让 Hub 详情接口直接认已上线方案即可去掉这段。
    offset, limit = 0, 200
    while True:
        try:
            resp = httpx.get(
                f"{base}/api/solutions",
                params={"offset": str(offset), "limit": str(limit)},
                headers=headers,
                timeout=timeout,
                trust_env=False,
            )
        except httpx.HTTPError as exc:
            raise RemoteSolutionError("无法连接 Blade Hub") from exc
        if resp.status_code != 200:
            raise RemoteSolutionError(f"查询 Solution 列表失败（HTTP {resp.status_code}）")
        try:
            payload = resp.json() if resp.content else {}
        except ValueError as exc:
            raise RemoteSolutionError("Blade Hub 返回的 Solution 列表不是合法 JSON") from exc
        items = payload.get("solutions") if isinstance(payload, dict) else None
        if not isinstance(items, list):
            raise RemoteSolutionError("Blade Hub 返回的 Solution 列表格式不对")
        for item in items:
            # Gitea 的 org / 仓库名不分大小写
            if (
                isinstance(item, dict)
                and str(item.get("org") or "").lower() == org.lower()
                and str(item.get("id") or "").lower() == name.lower()
            ):
                return
        total = payload.get("total")
        offset += len(items)
        if not items or not isinstance(total, int) or offset >= total:
            break
    raise SolutionNotVisibleError(f"找不到 Solution：{org}/{name}")


def download_and_unpack(
    registry_id: str | HubSolutionRef,
    *,
    user_solutions_root: Path,
    viewer_token: str | None,
    registry_url: str | None = None,
    service_token: str | None = None,
) -> str:
    """下载 ``org/name`` 并解到调用方提供的单次请求暂存目录。"""
    try:
        ref = (
            registry_id
            if isinstance(registry_id, HubSolutionRef)
            else hub_solution_ref_from_id(registry_id)
        )
    except SolutionRefError as exc:
        raise InvalidSolutionRefError(str(exc)) from exc
    org, name = ref.org, ref.name
    canonical_id = solution_ref_manifest_id(ref)
    url = (registry_url or normalized_registry_url()).rstrip("/")
    if not url:
        raise RemoteSolutionError("未配置 Blade Hub 服务地址，无法下载 Solution")
    # 服务令牌能读任意私有方案：先用当前用户自己的凭证确认他看得到
    ensure_solution_visible(url, org, name, viewer_token=viewer_token)
    token = service_token if service_token is not None else _service_token()
    data = fetch_solution_archive(url, org, name, service_token=token)

    root = Path(user_solutions_root)
    root.mkdir(parents=True, exist_ok=True)
    dest = (root / name).resolve()
    if dest.parent != root.resolve():
        raise RemoteSolutionError(f"Solution 名称不合法：{name!r}")
    with tempfile.TemporaryDirectory(prefix=f".{name}.incoming-", dir=root) as tmp:
        incoming = Path(tmp)
        _unpack_zip(data, incoming)
        if not (incoming / "solution.yaml").is_file():
            raise RemoteSolutionManifestError(
                "下载包缺 solution.yaml",
                registry_id=canonical_id,
                field="solution.yaml",
            )
        try:
            manifest = load_manifest(incoming)
        except SolutionLoadError as exc:
            raise RemoteSolutionManifestError(
                strip_package_path(str(exc), incoming),
                registry_id=canonical_id,
                field=exc.field,
                value=exc.value,
                allowed=exc.allowed,
            ) from exc
        if manifest.id != canonical_id:
            raise RemoteSolutionManifestError(
                "solution.yaml 的 id 必须与完整 Hub 坐标一致: "
                f"期望 {canonical_id!r}, 实际 {manifest.id!r}",
                registry_id=canonical_id,
                field="id",
                value=manifest.id,
                allowed=(canonical_id,),
            )

        backup: Path | None = None
        if dest.exists():
            backup = Path(tempfile.mkdtemp(prefix=f".{name}.backup-", dir=root))
            backup.rmdir()
            dest.rename(backup)
        try:
            incoming.rename(dest)
        except OSError:
            if backup is not None:
                backup.rename(dest)
            raise
        if backup is not None:
            shutil.rmtree(backup, ignore_errors=True)
    return name


def strip_package_path(message: str, dest: Path) -> str:
    """去掉校验消息里的服务端绝对路径,只保留包内相对文件名。"""
    return message.replace(f"{dest}{os.sep}", "").replace(str(dest), "solution")
