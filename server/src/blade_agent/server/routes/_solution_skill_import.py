"""Solution skill import helpers — BladeHub skill normalization and docker-exec moves.

Extracted from ``solution_name.py`` to stay under the 1500-line limit.
"""

from __future__ import annotations

import json
import logging
import re
import shutil
import subprocess
from pathlib import Path
from typing import Any

from packaging.version import Version

import yaml




log = logging.getLogger(__name__)


def _serialize_frontmatter(frontmatter: dict[str, Any]) -> str:
    """把 dict 序列化成 YAML frontmatter 文本块（含 --- 包裹）。"""
    if not frontmatter:
        return ""
    lines = ["---"]
    for key, value in frontmatter.items():
        if isinstance(value, list):
            # 列表项可能是 str / dict；逐项 dump
            if not value:
                lines.append(f"{key}: []")
                continue
            lines.append(f"{key}:")
            for item in value:
                if isinstance(item, str):
                    # 含特殊字符的串加引号
                    if any(c in item for c in ":#&*!|>'\"%@`"):
                        lines.append(f"  - {json.dumps(item, ensure_ascii=False)}")
                    else:
                        lines.append(f"  - {item}")
                else:
                    dumped = yaml.safe_dump(
                        item, allow_unicode=True, default_flow_style=False
                    ).rstrip()
                    # 缩进每行（yaml dump 出来是多行）
                    for ln in dumped.split("\n"):
                        lines.append(f"  {ln}" if ln else "")
        elif isinstance(value, dict):
            dumped = yaml.safe_dump(
                value, allow_unicode=True, default_flow_style=False
            ).rstrip()
            # 多行嵌套 dict 整体缩进
            for i, ln in enumerate(dumped.split("\n")):
                if i == 0:
                    lines.append(f"{key}: {ln}")
                else:
                    lines.append(f"  {ln}")
        elif isinstance(value, str):
            # 长字符串 / 含特殊字符的用 block scalar
            if "\n" in value or any(c in value for c in ":#&*!|>'\"%@`{}[],"):
                # block scalar
                lines.append(f"{key}: >-")
                for ln in value.split("\n"):
                    lines.append(f"  {ln}")
            else:
                lines.append(f"{key}: {value}")
        elif isinstance(value, bool):
            lines.append(f"{key}: {'true' if value else 'false'}")
        elif value is None:
            lines.append(f"{key}: null")
        else:
            lines.append(f"{key}: {value}")
    lines.append("---")
    return "\n".join(lines)


def _rewrite_skill_md_links(body: str, link_remap: dict[str, str]) -> tuple[str, list[str]]:
    """把 SKILL.md body 里的 markdown 链接 `[text](path)` 按 link_remap 重写路径。

    返回 (new_body, rewritten_links)。rewritten_links 是被改写的 [old → new] 列表。
    """
    if not link_remap:
        return body, []
    rewritten: list[str] = []
    # 匹配 [text](path) ，path 不含 ) 字符；不匹配 ![alt](path) 也无所谓（也改）
    link_re = re.compile(r"\[([^\]]+)\]\(([^)]+)\)")

    def repl(m: re.Match[str]) -> str:
        text, path = m.group(1), m.group(2)
        # 只重写相对路径（不含 scheme://）
        if "://" in path or path.startswith("#"):
            return m.group(0)
        # 去掉锚点
        path_no_anchor = path.split("#", 1)[0]
        for old, new in link_remap.items():
            if path_no_anchor == old or path_no_anchor.endswith("/" + old):
                new_path = path.replace(path_no_anchor, new)
                rewritten.append(f"{path} → {new_path}")
                return f"[{text}]({new_path})"
        return m.group(0)

    new_body = link_re.sub(repl, body)
    return new_body, rewritten


def _register_bladehub_skill(
    skill_dir: Path,
    resolved_meta: Any,
) -> dict[str, Any]:
    """把 BladeHub skill 转成 Solution 格式。

    BladeHub 有 versions/X.Y.Z/ 嵌套层，Solution 不需要这一层。
    只需要把 versions/<latest>/ 里的东西（tools.py、references/、data/、scripts/ 等）
    提到 skill 根目录，删掉 versions/、metadata.json、__pycache__。
    """
    report: dict[str, Any] = {
        "normalizations": [],
        "warnings": [],
    }

    if not skill_dir.is_dir():
        report["warnings"].append(f"目录不存在: {skill_dir}")
        return report

    # 找到 versions/ 里最新的版本目录，把里面的内容提上来
    versions_dir = skill_dir / "versions"
    if versions_dir.is_dir():
        version_dirs = sorted(
            [d for d in versions_dir.iterdir() if d.is_dir()],
            key=lambda d: Version(d.name),
            reverse=True,
        )
        if version_dirs:
            latest = version_dirs[0]
            for item in latest.iterdir():
                dst = skill_dir / item.name
                if not dst.exists():
                    shutil.move(str(item), str(dst))
                    report["normalizations"].append(
                        f"提起 versions/{latest.name}/{item.name} → {item.name}"
                    )
            # 删 versions/ 整层
            shutil.rmtree(versions_dir)
            report["normalizations"].append("删除 versions/ 目录")

    # 删 metadata.json（Solution 不需要）
    meta_file = skill_dir / "metadata.json"
    if meta_file.is_file():
        meta_file.unlink()
        report["normalizations"].append("删除 metadata.json")

    # 删 __pycache__/
    pycache = skill_dir / "__pycache__"
    if pycache.is_dir():
        shutil.rmtree(pycache)
        report["normalizations"].append("删除 __pycache__/")

    # 如果提起后 SKILL.md 有两份（根目录 + versions 里的），根目录的优先保留
    #（versions 里的 SKILL.md 被提到根目录时不会覆盖根目录已有的）

    return report


_normalize_imported_skill = _register_bladehub_skill


def _write_resource_readme(resource_dir: Path) -> None:
    """为 resource/ 写一个简单的 README.md 索引，列出所有 JSON 文件。"""
    if not resource_dir.is_dir():
        return
    files = sorted(f for f in resource_dir.glob("*.json") if f.is_file())
    if not files:
        return
    lines = [
        "# 资源清单",
        "",
        "由 BladeHub 导入流程自动生成的资源索引。",
        "（`data/*.json` 已规范化到此处，名字用 `__` 替代了原目录分隔符。）",
        "",
    ]
    for f in files:
        lines.append(f"- `{f.name}`")
    readme = resource_dir / "README.md"
    if not readme.exists():
        readme.write_text("\n".join(lines) + "\n", encoding="utf-8")


def _find_session_container(sandbox: Path) -> str | None:
    """找到 mount 了给定 sandbox path 的 docker 容器名。

    容器把 session workspace bind-mount 到自己的 /root/智能助手工作空间/<sid>/
    目录下。倒着查：列出所有 blade- 前缀的容器，inspect 看哪个 mount 包含
    sandbox 路径。找不到就返回 None（容器没起来）。
    """
    try:
        proc = subprocess.run(
            ["docker", "ps", "--format", "{{.Names}}"],
            capture_output=True,
            text=True,
            timeout=5,
        )
        if proc.returncode != 0:
            return None
        candidates = [
            n.strip()
            for n in proc.stdout.splitlines()
            if n.strip().startswith("blade-")
        ]
    except Exception:
        return None

    sandbox_resolved = str(sandbox.resolve())
    for name in candidates:
        try:
            insp = subprocess.run(
                ["docker", "inspect", name, "--format", "{{json .Mounts}}"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            if insp.returncode != 0:
                continue
            mounts = json.loads(insp.stdout) if insp.stdout.strip() else []
            for m in mounts:
                src = m.get("Source", "")
                # 容器 mount 的源是 sandbox 路径或其子目录
                if src == sandbox_resolved or src.startswith(sandbox_resolved + "/"):
                    return name
        except Exception:
            continue
    return None
