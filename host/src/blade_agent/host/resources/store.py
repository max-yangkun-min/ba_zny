"""会话资源仓:三类资源是同一个 store 的三种目录(设计 §3.1、§3.3)。

布局(host 侧,``runtime_state_dir(session)`` 下,沙盒挂载为 ``/root/.blade/runtime/<sid>``):

    plugins/<name>/      workflows/<name>/      hooks/<name>/
      .resource.json   {"kind","name","digest","source":"account"|"manual"}
    skills/<plugin>/<skill>/        ← 插件 skill 投影(带 .plugin-owner 标记)
    skills/<plugin>/mcp-<server>/   ← 插件 MCP 合成 skill(SKILL.md + mcp.json)

安装 = 临时目录 → os.replace 交换;失败旧版原地不动。无 backup/tombstone。
账号级缓存 ``<user .blade>/registry-cache/<kind>/<name>/<digest>/``:同一 digest 只下载一次。
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import logging
import re
import shutil
import uuid
import posixpath
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator

from .fetch import PackageError, extract_package, read_manifest_bytes
from .limits import LIMITS

logger = logging.getLogger(__name__)

KINDS = ("plugins", "workflows", "hooks")

# name/digest 直接来自 Hub 响应,要当不可信输入:只允许单段安全字符,
# 否则 cache_root/kind/name/digest 拼路径可被绝对路径或 .. 带出根目录。
_SAFE_SEGMENT_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _safe_segment(value: str, *, what: str) -> str:
    if not _SAFE_SEGMENT_RE.fullmatch(value) or ".." in value:
        raise PackageError(f"非法{what}: {value!r}")
    return value


@dataclass(frozen=True, slots=True)
class Installed:
    kind: str
    name: str
    digest: str
    source: str  # account | manual
    path: Path


@dataclass(frozen=True, slots=True)
class PluginStatus:
    name: str
    status: str
    reason: str | None = None


class ResourceStore:
    """``root`` 挂载进沙盒(包内容必须对沙盒可见);``meta_root`` 是 host 侧独立目录,
    **绝不挂载**——digest/source/属主/事务哨兵这些生命周期账本若放进可写树,
    沙盒里的项目代码就能伪造它们躲过卸载、或借恢复流程搬移目录(28 轮评审的最大教训)。"""

    def __init__(self, root: Path, cache_root: Path, meta_root: Path | None = None) -> None:
        self.root = root
        self.cache_root = cache_root
        # 默认放在 root 的兄弟位置:沙盒只挂 root 本身,兄弟目录天然 host-only
        self.meta_root = meta_root if meta_root is not None else root.parent / f".{root.name}-meta"

    def _meta_path(self, kind: str, name: str) -> Path:
        return self.meta_root / kind / f"{name}.json"

    def _owner_path(self, plugin: str) -> Path:
        return self.meta_root / "skills" / f"{plugin}.owner"

    def _txn_path(self, plugin: str) -> Path:
        return self.meta_root / "skills" / f"{plugin}.txn"

    def _plugin_status_path(self, plugin: str) -> Path:
        return self.meta_root / "plugins" / f"{_safe_segment(plugin, what='插件名')}.status.json"

    # ------------------------------------------------------------ 查询

    def dir(self, kind: str, name: str) -> Path:
        if kind not in KINDS:
            raise PackageError(f"非法资源类型: {kind!r}")
        return self.root / kind / _safe_segment(name, what="资源名")

    def list(self, kind: str) -> list[Installed]:
        base = self.root / kind
        if not base.is_dir():
            return []
        out: list[Installed] = []
        for p in sorted(base.iterdir()):
            if not p.is_dir() or p.name.startswith("."):
                continue
            if not _SAFE_SEGMENT_RE.fullmatch(p.name):
                # 沙盒代码能在可写树里造任意目录名:不合法的名字在列表层就滤掉,
                # 否则下游 uninstall/dir() 的 _safe_segment 会在对账主循环里抛
                # PackageError,把每一轮同步(和首轮聊天的有界等待)一起打死
                continue
            marker = self._meta_path(kind, p.name)
            digest, source = "", "manual"
            if marker.is_file():
                try:
                    if marker.stat().st_size <= LIMITS.marker_bytes:  # 纵深:host 侧也封顶
                        meta = json.loads(marker.read_text("utf-8"))
                        digest = str(meta.get("digest") or "")
                        source = str(meta.get("source") or "manual")
                except (OSError, ValueError, RecursionError):
                    pass
            out.append(Installed(kind, p.name, digest, source, p))
        return out

    def get(self, kind: str, name: str) -> Installed | None:
        return next((i for i in self.list(kind) if i.name == name), None)

    def meta(self, kind: str, name: str) -> dict:
        """host 侧账本原文(空 dict = 无记录/损坏)。"""
        p = self._meta_path(kind, name)
        try:
            if p.is_file() and p.stat().st_size <= LIMITS.marker_bytes:
                data = json.loads(p.read_text("utf-8"))
                if isinstance(data, dict):
                    return data
        except (OSError, ValueError, RecursionError):
            pass
        return {}

    def plugin_statuses(self) -> list[PluginStatus]:
        base = self.meta_root / "plugins"
        if not base.is_dir():
            return []
        out = []
        for path in sorted(base.glob("*.status.json")):
            try:
                data = json.loads(path.read_text("utf-8"))
                if isinstance(data, dict) and isinstance(data.get("name"), str):
                    out.append(PluginStatus(data["name"], str(data.get("status") or "invalid"), data.get("reason")))
            except (OSError, ValueError, RecursionError):
                pass
        return out

    def _set_plugin_status(self, name: str, status: str, reason: str | None = None) -> bool:
        if not _SAFE_SEGMENT_RE.fullmatch(name) or ".." in name:
            return False
        path = self._plugin_status_path(name)
        payload = {"name": name, "status": status, "reason": reason}
        try:
            if path.is_file() and json.loads(path.read_text("utf-8")) == payload:
                return False
        except (OSError, ValueError, RecursionError):
            pass
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False), "utf-8")
        return True

    def set_plugin_status(self, name: str, status: str, reason: str | None = None) -> bool:
        return self._set_plugin_status(name, status, reason)

    def clear_plugin_status(self, name: str) -> bool:
        path = self._plugin_status_path(name)
        if not path.exists():
            return False
        path.unlink()
        return True

    def quarantine(self, kind: str, name: str) -> None:
        """内容被篡改:清账本 digest,下轮对账重装干净副本。"""
        self._meta_path(kind, name).unlink(missing_ok=True)

    # ------------------------------------------------------------ 缓存

    def _cache_dir(self, kind: str, name: str, digest: str) -> Path:
        if kind not in KINDS:
            raise PackageError(f"非法资源类型: {kind!r}")
        name = _safe_segment(name, what="资源名")
        digest = _safe_segment(digest, what="digest") if digest else "nodigest"
        return self.cache_root / kind / name / digest

    def cached(self, kind: str, name: str, digest: str) -> Path | None:
        p = self._cache_dir(kind, name, digest)
        return p if p.is_dir() else None

    def cache_put(self, kind: str, name: str, digest: str, raw_zip: bytes) -> Path:
        final = self._cache_dir(kind, name, digest)
        if final.is_dir():
            return final
        tmp = final.parent / f".{final.name}.{uuid.uuid4().hex}.tmp"
        tmp.parent.mkdir(parents=True, exist_ok=True)
        extract_package(raw_zip, tmp)
        try:
            tmp.replace(final)
        except OSError:
            shutil.rmtree(tmp, ignore_errors=True)
            if not final.is_dir():
                raise
        # 旧 digest 的缓存不再需要
        for old in final.parent.iterdir():
            if old.is_dir() and old != final and not old.name.startswith("."):
                shutil.rmtree(old, ignore_errors=True)
        return final

    # ------------------------------------------------------------ 安装/卸载

    def install(self, kind: str, name: str, digest: str, package: Path, *, source: str = "account") -> Installed:
        """从缓存/任意目录复制成正式目录(stage → swap)。"""
        target = self.dir(kind, name)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.parent / f".{name}.{uuid.uuid4().hex}.tmp"
        # 首装先写占位账本(source 已定、digest 留空):崩在包交换之后、终写之前
        # 时 list() 仍认得这是 account 资源(digest 空 → 对账重装自愈)——否则
        # 缺 meta 的目录会被当成 manual,两个手装保护分支把它永远跳过。
        # 覆盖安装不动旧账本:失败/崩溃时旧 digest 原样保留(last-good),
        # 磁盘若已换新则靠 digest 不匹配自愈。
        placeholder = self._meta_path(kind, name)
        fresh_meta = not placeholder.exists()
        if fresh_meta:
            placeholder.parent.mkdir(parents=True, exist_ok=True)
            placeholder.write_text(
                json.dumps({"kind": kind, "name": name, "digest": "", "source": source}), "utf-8"
            )
        try:
            shutil.copytree(package, tmp, symlinks=False)
            if kind == "plugins":
                validate_plugin_manifest(tmp, expected_name=name)
            # 插件投影必须在包目录交换之前完成:投影若失败(如包里同时带
            # skills/mcp-x 目录和名为 x 的 MCP server 导致 mkdir 冲突),
            # 旧版本的包目录和技能投影都还原封不动,下轮对账 digest 不命中会重试;
            # 反过来先换包再投影,失败时旧版已被 _swap_in 丢弃,会话就没插件可用了。
            # 旧投影保留到包交换成功之后:投影已换新、包交换却失败时,必须把旧投影
            # 换回来,不能留下"技能是新版、包还是旧版"的错拼状态。
            proj_old: Path | None = None
            projected = False
            if kind == "plugins":
                try:
                    proj_old = self._project_plugin(name, tmp)
                except FileExistsError as exc:
                    raise PackageError(f"插件投影发生目录冲突: {exc}") from exc
                projected = True
            try:
                self._swap_in(tmp, target)
            except BaseException:
                if projected:
                    self._restore_projection(name, proj_old)
                raise
            if projected:
                # 两半都换完 → 阶段推进为 committed 再删:崩在这两步之间时,
                # 恢复流程看到 committed 只需清哨兵,不会把新投影误退回旧版
                with contextlib.suppress(OSError):
                    self._txn_path(name).write_text("committed", "utf-8")
                self._txn_path(name).unlink(missing_ok=True)
            if proj_old is not None:
                shutil.rmtree(proj_old, ignore_errors=True)
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            if fresh_meta and not target.exists():  # 首装失败:占位账本一并撤销,不留孤儿
                self._meta_path(kind, name).unlink(missing_ok=True)
            raise
        # 终写账本(host-only,沙盒摸不到):hooks 额外记 hook.json 的内容哈希——
        # 包内容本身挂载可写,沙盒代码可以改完 hook.json 坐等 digest 命中不重装;
        # 发现层校验哈希,篡改即隔离并清 digest 触发下轮重装干净副本
        record: dict = {"kind": kind, "name": name, "digest": digest, "source": source}
        if kind == "hooks":
            hook_file = target / "hook.json"
            if hook_file.is_file():
                record["sha256"] = hashlib.sha256(hook_file.read_bytes()).hexdigest()
        meta = self._meta_path(kind, name)
        meta.write_text(json.dumps(record), "utf-8")
        if kind == "plugins":
            with contextlib.suppress(OSError):
                self._set_plugin_status(name, "valid")
        return Installed(kind, name, digest, source, target)

    def uninstall(self, kind: str, name: str) -> None:
        if kind == "plugins":
            self._unproject_plugin(name)
        shutil.rmtree(self.dir(kind, name), ignore_errors=True)
        self._meta_path(kind, name).unlink(missing_ok=True)
        if kind == "plugins":
            with contextlib.suppress(OSError):
                self._set_plugin_status(name, "missing", "插件未安装或已从账号安装集合移除")
        # 账号级缓存一并驱逐:每类只装 12 个,但装了又卸的名字各留 200MiB 缓存
        # 会无界累积;重装同 digest 的代价只是再下载一次
        self.cache_evict(kind, name)

    def cache_evict(self, kind: str, name: str) -> None:
        if kind in KINDS and _SAFE_SEGMENT_RE.fullmatch(name):
            shutil.rmtree(self.cache_root / kind / name, ignore_errors=True)

    @staticmethod
    def _swap_in(tmp: Path, target: Path) -> None:
        old = target.parent / f".{target.name}.{uuid.uuid4().hex}.old"
        moved = False
        if target.exists():
            target.replace(old)
            moved = True
        try:
            tmp.replace(target)
        except BaseException:
            # 第二步失败不能留下"没有任何在役版本"的状态:把旧版换回去(last-good)
            if moved and old.exists() and not target.exists():
                old.replace(target)
            raise
        if moved:
            shutil.rmtree(old, ignore_errors=True)

    def cleanup_stray(self) -> int:
        n = 0
        # 未闭合的插件安装事务先处理:崩在"投影已换新、包还没换"的窗口时,
        # 把投影退回哨兵记下的旧版(与未动的包配对);必须先于通用 .old 清扫,
        # 否则那条"target 存在 → 删 .old"的规则会把唯一的旧投影删掉。
        # 哨兵在 host-only meta 树,内容可信;仍保留模式校验作纵深。
        skills = self.skill_root()
        meta_skills = self.meta_root / "skills"
        if meta_skills.is_dir():
            for txn in list(meta_skills.glob("*.txn")):
                plugin = txn.name[: -len(".txn")]
                if not _SAFE_SEGMENT_RE.fullmatch(plugin):
                    txn.unlink(missing_ok=True)
                    continue
                content = ""
                with contextlib.suppress(OSError):
                    content = txn.read_text("utf-8").strip()
                if content == "committed":
                    # 两半都已换完,只是没来得及删哨兵:什么都不用还原
                    txn.unlink(missing_ok=True)
                    n += 1
                    continue
                old_name = content.removeprefix("swap:")
                ns = skills / plugin
                old: Path | None = None
                if old_name and re.fullmatch(rf"\.{re.escape(plugin)}\.[0-9a-f]{{32}}\.old", old_name):
                    cand = skills / old_name
                    if cand.parent == skills and cand.is_dir():
                        old = cand
                shutil.rmtree(ns, ignore_errors=True)
                if old is not None:
                    old.replace(ns)
                else:
                    self._owner_path(plugin).unlink(missing_ok=True)  # 首装回滚:属主一并撤销
                txn.unlink(missing_ok=True)
                n += 1
        # skills 投影目录与三类资源目录同一套 stage/swap 约定,一并清扫/恢复
        for base in [self.root / kind for kind in KINDS] + [self.skill_root()]:
            if not base.is_dir():
                continue
            for p in base.iterdir():
                if not (p.is_dir() and p.name.startswith(".")):
                    continue
                if p.name.endswith(".tmp"):
                    shutil.rmtree(p, ignore_errors=True)
                    n += 1
                elif p.name.endswith(".old"):
                    # 崩在"旧版已挪走、新版没换上"的窗口:.old 是仅存的 last-good,
                    # 正式目录不在就换回去,在才删——不能无脑清。
                    # 目录名格式 .{name}.{32hex}.old,而资源名本身允许带点:
                    # 必须从右侧剥 uuid 段,按第一个点切会把 foo.bar 恢复成 foo
                    stem = p.name[1 : -len(".old")]
                    name, _, hexpart = stem.rpartition(".")
                    if len(hexpart) != 32 or not all(c in "0123456789abcdef" for c in hexpart) or not name:
                        shutil.rmtree(p, ignore_errors=True)
                        n += 1
                        continue
                    target = p.parent / name
                    if target.exists():
                        shutil.rmtree(p, ignore_errors=True)
                    else:
                        p.replace(target)
                    n += 1
        return n

    # ------------------------------------------------------------ 插件 → 技能池投影

    def skill_root(self) -> Path:
        return self.root / "skills"

    def _project_plugin(self, plugin: str, package: Path) -> Path | None:
        """插件的 skills/ 与 mcp.json 投影为 ``skills/<plugin>/…``,整命名空间替换。"""
        ns = self.skill_root() / plugin
        if ns.is_dir() and not self._owner_path(plugin).is_file():
            # 命名空间已存在且 host 侧无属主记录 = 用户手工放置的技能目录。
            # 整命名空间替换会把它连根抹掉——账号同步不允许静默清除用户内容,拒绝安装。
            # (属主记录在 meta 树:沙盒代码伪造不了"这是插件投影"来骗删。)
            raise PackageError(f"技能目录 {plugin}/ 已被非插件内容占用,拒绝投影覆盖")
        tmp = ns.parent / f".{plugin}.{uuid.uuid4().hex}.tmp"
        tmp.mkdir(parents=True, exist_ok=True)
        try:
            skills_dir = package / "skills"
            if skills_dir.is_dir():
                for sd in sorted(skills_dir.iterdir()):
                    if sd.is_dir() and not sd.is_symlink() and (sd / "SKILL.md").is_file():
                        shutil.copytree(sd, tmp / sd.name, symlinks=False)
                        (tmp / sd.name / ".plugin-owner").write_text(plugin, "utf-8")
                        bundled_mcp = tmp / sd.name / "mcp.json"
                        if bundled_mcp.is_file():
                            try:
                                bundled_payload = read_manifest_bytes(
                                    bundled_mcp, LIMITS.mcp_manifest_bytes
                                )
                                bundled_data = (
                                    json.loads(bundled_payload.decode("utf-8"))
                                    if bundled_payload is not None
                                    else None
                                )
                            except (OSError, UnicodeDecodeError, ValueError, RecursionError):
                                bundled_data = None
                            if bundled_data is None:
                                bundled_mcp.unlink(missing_ok=True)
                            elif not isinstance(bundled_data, dict):
                                bundled_mcp.unlink(missing_ok=True)
                            elif bundled_data.get("type") == "streamable-http" and bundled_data.get("headers"):
                                bundled_mcp.unlink()
            for server, spec in _mcp_servers(package).items():
                d = tmp / f"mcp-{server}"
                if d.exists():
                    logger.warning("插件 mcp.json 的 server %r 与内嵌 Skill 目录冲突,跳过投影", server)
                    continue
                d.mkdir()
                (d / ".plugin-owner").write_text(plugin, "utf-8")
                (d / "mcp.json").write_text(json.dumps(spec, ensure_ascii=False), "utf-8")
                (d / "SKILL.md").write_text(
                    f"---\nname: {plugin}-mcp-{server}\ndescription: 插件 {plugin} 提供的 MCP 工具组 {server}。"
                    f"需要用其工具时调用。\n---\n\n# {plugin} / {server}\n\n使用 available_skills 提供的 tool_command 调用；默认加 `--json`，并将返回的 `meta` 按 `_meta` 理解。每次调用都是独立进程，stdio 状态不会跨调用。\n",
                    "utf-8",
                )
            # 保留旧投影(返回给调用方):包交换成功前不能丢——见 install() 的回滚。
            # 换入前先在 host-only meta 树写事务哨兵:进程若崩在"投影已换新、
            # 包还没换"的窗口,cleanup_stray 靠它把投影退回旧版与未动的包配对。
            old = ns.parent / f".{plugin}.{uuid.uuid4().hex}.old"
            moved = False
            if ns.exists():
                ns.replace(old)
                moved = True
            txn = self._txn_path(plugin)
            txn.parent.mkdir(parents=True, exist_ok=True)
            txn.write_text(f"swap:{old.name if moved else ''}", "utf-8")
            try:
                tmp.replace(ns)
            except BaseException:
                if moved and old.exists() and not ns.exists():
                    old.replace(ns)
                txn.unlink(missing_ok=True)
                raise
            self._owner_path(plugin).write_text(plugin, "utf-8")
            return old if moved else None
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            raise

    def _restore_projection(self, plugin: str, old: Path | None) -> None:
        """包交换失败:丢掉刚换入的新投影,把旧投影(如有)换回去。"""
        ns = self.skill_root() / plugin
        shutil.rmtree(ns, ignore_errors=True)
        if old is not None and old.exists():
            old.replace(ns)
        else:
            self._owner_path(plugin).unlink(missing_ok=True)  # 首装回滚:属主记录一并撤销
        self._txn_path(plugin).unlink(missing_ok=True)

    def _unproject_plugin(self, plugin: str) -> None:
        if self._owner_path(plugin).is_file():  # 只删自己投影的命名空间
            shutil.rmtree(self.skill_root() / plugin, ignore_errors=True)
            self._owner_path(plugin).unlink(missing_ok=True)

    def project_plugin(self, plugin: str) -> None:
        """将已安装插件投影到技能池；激活状态由 ResourceRuntime 持有。"""
        installed = self.get("plugins", plugin)
        if installed is None:
            raise PackageError(f"插件未安装: {plugin}")
        if installed.path.is_symlink():
            raise PackageError("插件安装根目录不允许符号链接")
        # installed.path 可被沙盒写入；先拒绝已存在的符号链接，避免普通路径误跟随。
        for path in installed.path.rglob("*"):
            if path.is_symlink():
                raise PackageError(f"插件包含不安全的符号链接: {path.name}")
        old = self._project_plugin(plugin, installed.path)
        # _project_plugin uses the same crash-recovery protocol as install(); a
        # standalone activation must commit it before discarding the old tree.
        with contextlib.suppress(OSError):
            self._txn_path(plugin).write_text("committed", "utf-8")
        self._txn_path(plugin).unlink(missing_ok=True)
        if old is not None:
            shutil.rmtree(old, ignore_errors=True)

    def unproject_plugin(self, plugin: str) -> None:
        self._unproject_plugin(plugin)


def _mcp_servers(package: Path) -> dict[str, dict]:
    raw = package / "mcp.json"
    payload = read_manifest_bytes(raw, LIMITS.mcp_manifest_bytes)  # no-follow 有界读
    if payload is None:
        return {}
    try:
        data = json.loads(payload.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError):
        return {}
    servers = data.get("mcpServers") if isinstance(data, dict) else None
    if not isinstance(servers, dict):
        return {}
    import importlib.resources as resources
    schema = json.loads(resources.files(__package__).joinpath("mcp.schema.json").read_text("utf-8"))
    # Validate the document envelope once, then validate each entry independently
    # so one bad server cannot hide otherwise usable descriptors.
    if not isinstance(data, dict) or set(data) - {"$schema", "mcpServers"} or data.get("$schema") != schema["$id"] or not isinstance(servers, dict):
        logger.warning("插件 mcp.json 顶层配置无效,跳过投影")
        return {}
    from jsonschema import RefResolver
    validator = Draft202012Validator(schema["$defs"]["server"], resolver=RefResolver.from_schema(schema))
    out: dict[str, dict] = {}
    for name, spec in list(servers.items())[: LIMITS.mcp_servers_per_plugin]:
        if not isinstance(spec, dict) or not isinstance(name, str) or not name.replace("-", "").replace("_", "").isalnum():
            continue
        errors = list(validator.iter_errors(data.get("mcpServers", {}).get(name)))
        if errors:
            logger.warning("插件 mcp.json 的 server %r 配置无效,跳过投影: %s", name, errors[0].message)
            continue
        if spec["type"] == "sse":
            logger.warning("插件 mcp.json 的 server %r 使用暂不支持的 SSE，跳过", name)
            continue
        if spec["type"] == "stdio":
            if not spec["command"].strip():
                logger.warning("插件 mcp.json 的 server %r command 为空，跳过", name)
                continue
            if "cwd" in spec:
                logger.warning("插件 mcp.json 的 server %r 使用暂不支持的 cwd,跳过投影", name)
                continue
            out[name] = {"type": "stdio", "command": spec["command"]}
            for key in ("args", "env"):
                if key in spec:
                    out[name][key] = spec[key]
            continue
        try:
            parsed = urlsplit(spec["url"])
        except ValueError:
            logger.warning("插件 mcp.json 的 server %r URL 无法解析,跳过投影", name)
            continue
        if parsed.scheme not in {"http", "https"} or not parsed.hostname or parsed.username or parsed.password or parsed.fragment:
            logger.warning("插件 mcp.json 的 server %r URL 不安全,跳过投影", name)
            continue
        try:
            parsed.port
        except ValueError:
            logger.warning("插件 mcp.json 的 server %r URL 端口无效,跳过投影", name)
            continue
        if parsed.scheme == "http" and parsed.hostname not in {"localhost", "127.0.0.1", "::1"}:
            logger.warning("插件 mcp.json 的 server %r 非回环 HTTP 必须使用 HTTPS,跳过投影", name)
            continue
        headers = spec.get("headers", {})
        if headers:
            logger.warning("插件 mcp.json 的 HTTP server %r 暂不支持携带插件认证,跳过投影", name)
            continue
        if not isinstance(headers, dict) or not all(isinstance(k, str) and isinstance(v, str) and ((v.startswith("env:MCP_") and v[8:].replace("_", "").isalnum()) or (v.startswith("file:/run/secrets/") and posixpath.normpath(v[5:]).startswith("/run/secrets/"))) for k, v in headers.items()):
            logger.warning("插件 mcp.json 的 HTTP server %r 认证必须使用 env:/file: 引用,跳过投影", name)
            continue
        out[name] = {"type": "streamable-http", "url": spec["url"], "headers": headers}

    return out


def validate_plugin_manifest(package: Path, *, expected_name: str | None = None) -> None:
    raw = read_manifest_bytes(package / "plugin.json", LIMITS.workflow_manifest_bytes)
    if raw is None:
        raise PackageError("插件缺少 plugin.json 或文件不可读")
    try:
        data = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError, RecursionError) as exc:
        raise PackageError(f"plugin.json 不是合法 JSON: {exc}") from exc
    import importlib.resources as resources
    schema = json.loads(resources.files(__package__).joinpath("plugin.schema.json").read_text("utf-8"))
    # The normative text (§5.2/§8.1) deliberately has narrower failure
    # boundaries than the published schema. Never mutate that vendored schema.
    if isinstance(data, dict):
        data = dict(data)
        for key in set(data) - set(schema["properties"]):
            logger.warning("plugin.json 未知字段 %r，忽略", key)
            del data[key]
        extensions = data.pop("extensions", {})
        if not isinstance(extensions, dict):
            logger.warning("plugin.json extensions 不是对象，忽略")
        # Namespace contents belong to their client implementation, not core
        # validation. Unsupported namespaces must not be validated (§8.1).
    err = next(Draft202012Validator(schema).iter_errors(data), None)
    if err is not None:
        location = ".".join(str(p) for p in err.path) or "根对象"
        label = {"additionalProperties": "additional properties", "required": "required property"}.get(err.validator, err.validator)
        raise PackageError(f"插件 manifest 校验失败({location}): {label}: {err.message}")
    # JSON Schema uses regex search; Python `$` also accepts a final newline.
    # The normative name character set applies to the entire value.
    if not re.fullmatch(schema["properties"]["name"]["pattern"], data["name"]):
        raise PackageError("插件 manifest 校验失败(name): 名称包含非法字符")
    if expected_name is not None and data.get("name") != expected_name:
        raise PackageError(f"插件 manifest 校验失败(name): 与 Hub 包名 {expected_name!r} 不一致")


__all__ = ["Installed", "KINDS", "PackageError", "PluginStatus", "ResourceStore", "validate_plugin_manifest"]
