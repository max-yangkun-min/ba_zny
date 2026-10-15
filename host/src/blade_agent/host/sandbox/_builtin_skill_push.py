"""blade-agent 重启后向 blade-sandbox-service 推送内置 skill 内容（design.html §08）。

原来的直连 docker 路径把 builtin/skills 整个目录当只读 bind mount 挂进沙盒容器，
跟 blade-agent 自己同机、随时能拿到最新内容，天然不需要"推送"这个概念。拆分成
两台机器之后，Sandbox Service 自己从不主动去抓（真正的权威内容方是 blade-agent，
design.html §08"判断原则"：内容归属方负责分发），SkillService.PushBuiltinSkills
就是这条分发路径的唯一实现，但直到这次真机联调才发现：客户端（这个模块之前
完全不存在）一直没人写，SandboxServiceProvider 接入以来沙盒容器的
/root/.agents/skills 一直是空目录——sandbox-browser 这类内置 skill 读不到，是
真机复现过的真实故障，不是假设。
"""

from __future__ import annotations

import hashlib
import io
import logging
import tarfile
from pathlib import Path

from ._blade_sandbox_client import BladeSandboxGrpcClient
from ._docker_threads import sandbox_support_to_thread
from ._service_publish_lock import service_publish_lock

logger = logging.getLogger(__name__)

def _builtin_fingerprint(root: Path) -> str:
    """跟 Go 侧 internal/skillsync.BuiltinFingerprint（fingerprint.go）逐字节对齐
    的算法：sha256(按相对路径排序后，逐文件拼接"相对路径字节 + 内容字节")。两边
    必须算法一致——PushBuiltinSkillsChunk 带的 fingerprint 是服务端落盘后重新
    计算一遍来核对完整性的依据（service.go 不信任客户端报的值，只信任自己按
    同一算法重算的结果），算法对不上会导致每次推送都被 DataLoss 拒绝。
    """
    # Path ordering compares components; Go sorts the complete relative path.
    # For example, a/child must follow a.txt in the shared wire fingerprint.
    files = sorted(
        (p for p in root.rglob("*") if p.is_file()),
        key=lambda p: p.relative_to(root).as_posix(),
    )
    digest = hashlib.sha256()
    for f in files:
        rel = f.relative_to(root).as_posix()
        digest.update(rel.encode("utf-8"))
        digest.update(f.read_bytes())
    return digest.hexdigest()


def _build_tar(root: Path) -> bytes:
    """tar 条目名必须是相对路径（不带前导 "./"）——跟 Go 侧
    replaceDirFromTar(service.go) 用 filepath.Join(tmp, hdr.Name) 直接落盘的
    约定对齐，且必须跟 _builtin_fingerprint 用的同一份相对路径字符串一致，
    否则服务端落盘后重算的指纹会跟客户端传来的对不上。
    """
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for f in sorted(p for p in root.rglob("*") if p.is_file()):
            arcname = f.relative_to(root).as_posix()
            tar.add(f, arcname=arcname)
    return buf.getvalue()


async def push_builtin_skills_if_needed(
    client: BladeSandboxGrpcClient, builtin_dir: Path, lock_path: Path | None = None
) -> None:
    """核对 + 按需推送。最佳努力：任何失败只记警告，不阻断沙盒创建——内置 skill
    缺失只影响依赖它的功能（比如 sandbox-browser 这类技能），不该让整个沙盒
    EnsureRunning 失败。
    """
    try:
        if not builtin_dir.is_dir():
            logger.warning("builtin/skills 目录不存在，跳过内置 skill 推送: %s", builtin_dir)
            return
        async with service_publish_lock(lock_path):
            fingerprint = await sandbox_support_to_thread(_builtin_fingerprint, builtin_dir)
            reconcile = await client.reconcile_builtin_skills(fingerprint)
            if not reconcile.needs_push:
                logger.debug("内置 skill 指纹与远端一致，跳过推送: %s", fingerprint)
                return
            tar_data = await sandbox_support_to_thread(_build_tar, builtin_dir)
            await client.push_builtin_skills(tar_data, fingerprint)
            logger.info("已推送内置 skill 到 blade-sandbox-service: fingerprint=%s", fingerprint)
    except Exception:
        logger.warning("内置 skill 推送失败（gRPC），沙盒内置技能本次可能不可用", exc_info=True)
