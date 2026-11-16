"""校验 Go 侧硬编码的数据库 schema 版本没有落后 Alembic head。

`ba/internal/db/db.go` 的 `RequiredRevision` 决定 Go 愿不愿意接管数据库：SQLite
不一致时会不停重试（网关永远起不来），PostgreSQL 直接拒绝启动。它必须等于
`server/alembic/versions/` 的 head，但加迁移的人经常忘记同步，而每次同步都只改
一行、不会产生任何编译错误。

这个问题已经出现过三次（#2341 / #2575 / #4510）。Go 侧的
`TestRequiredRevisionMatchesAlembicHead` 能捕获它，但那个测试只在 `validate-ba`
里跑，而 `validate-ba` 依赖 `changes` job，`changes` 在 pull_request 下整体跳过——
PR 阶段等于没有检查。所以这里用纯文本解析做同样的比对，好放进 quick-checks：
不需要 Go 工具链，也不需要装应用依赖。

用法（仓库根）：

    python scripts/check_required_revision.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
VERSIONS_DIR = REPO_ROOT / "server" / "alembic" / "versions"
DB_GO = REPO_ROOT / "ba" / "internal" / "db" / "db.go"

# 与 ba/internal/db/db_test.go 的正则保持一致：迁移文件里的 revision 可以带类型注解。
REVISION_RE = re.compile(r"""(?m)^revision\s*(?::[^=]+)?=\s*["']([A-Za-z0-9_]+)["']""")
DOWN_REVISION_RE = re.compile(r"""(?m)^down_revision\s*(?::[^=]+)?=\s*(.+)$""")
REFERENCE_RE = re.compile(r"""["']([A-Za-z0-9_]+)["']""")
REQUIRED_REVISION_RE = re.compile(
    r"""(?m)^const\s+RequiredRevision\s*=\s*["']([A-Za-z0-9_]+)["']"""
)


def alembic_head() -> str:
    """返回唯一的 head。多个 head（未 merge 的分支）本身就说明这次改动有问题。"""
    files = sorted(VERSIONS_DIR.glob("*.py"))
    if not files:
        raise SystemExit(f"no alembic revisions under {VERSIONS_DIR}")

    revisions: list[str] = []
    referenced: set[str] = set()
    for path in files:
        source = path.read_text(encoding="utf-8")
        match = REVISION_RE.search(source)
        if match is None:
            continue
        revisions.append(match.group(1))
        down = DOWN_REVISION_RE.search(source)
        if down is not None:
            referenced.update(REFERENCE_RE.findall(down.group(1)))

    heads = [revision for revision in revisions if revision not in referenced]
    if len(heads) != 1:
        raise SystemExit(
            f"expected exactly one alembic head, got {heads}; "
            "run `cd server && uv run alembic heads` and merge the branches"
        )
    return heads[0]


def required_revision() -> str:
    match = REQUIRED_REVISION_RE.search(DB_GO.read_text(encoding="utf-8"))
    if match is None:
        raise SystemExit(f"cannot find RequiredRevision in {DB_GO}")
    return match.group(1)


def main() -> int:
    head = alembic_head()
    required = required_revision()
    if head != required:
        print(
            f"RequiredRevision is stale: alembic head is {head}, "
            f"but ba/internal/db/db.go requires {required}.\n"
            f"Update `const RequiredRevision` in ba/internal/db/db.go to {head}.",
            file=sys.stderr,
        )
        return 1
    print(f"RequiredRevision matches alembic head ({head})")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
