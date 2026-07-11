"""路径解析容错回归测试。

直接运行：
    python tests/test_path_resolve.py

覆盖核心修复：LLM 传 tool 参数时常在中文/连字符之间插空格
（如 `演示输入 - 关闭识图/招标文件 - xxx.docx`），相对路径必须锚定到会话工作区后
再做去空格 fuzzy 匹配；显式路径彻底解析不出时，回退到步骤 2 已复制好的招标文件。
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from template_fill import _resolve_output_tender  # noqa: E402

SKILL_WS = "投标文件生成与编辑"


def _make_session() -> Path:
    session = Path(tempfile.mkdtemp(prefix="path-resolve-"))
    # 上传目录（真实名称无空格）
    up = session / "演示输入-关闭识图"
    up.mkdir(parents=True)
    (up / "招标文件-社区服务中心智能化改造项目.docx").write_bytes(b"PK\x03\x04 fake docx")
    # 步骤 2 复制到的原始资料目录
    prep = session / SKILL_WS / "原始资料" / "招标文件"
    prep.mkdir(parents=True)
    (prep / "招标文件-社区服务中心智能化改造项目.docx").write_bytes(b"PK\x03\x04 fake docx")
    return session


def test_resolve_tender_tolerates_spaces_around_hyphen():
    """LLM 插空格的相对路径应能锚定 + fuzzy 命中真实文件。"""
    session = _make_session()
    mangled = "演示输入 - 关闭识图/招标文件 - 社区服务中心智能化改造项目.docx"
    resolved = _resolve_output_tender(session, mangled)
    assert resolved is not None, "应解析出招标文件，而不是 None"
    assert resolved.name == "招标文件-社区服务中心智能化改造项目.docx", resolved
    assert resolved.is_file(), resolved


def test_resolve_tender_falls_back_on_garbage():
    """完全无效的显式路径 → 仍能在会话内按关键词兜底到真实招标文件，而不是报错。"""
    session = _make_session()
    resolved = _resolve_output_tender(session, "完全不存在 / 乱传的 - 路径.docx")
    assert resolved is not None, "应兜底到会话内的招标文件，而不是 None"
    assert "招标文件" in resolved.name, resolved
    assert resolved.is_file(), resolved


def test_resolve_tender_empty_uses_prepared_dir():
    """tender_file 为空时直接用 原始资料/招标文件。"""
    session = _make_session()
    resolved = _resolve_output_tender(session, "")
    assert resolved is not None and resolved.parent.name == "招标文件", resolved


def main() -> None:
    tests = [
        test_resolve_tender_tolerates_spaces_around_hyphen,
        test_resolve_tender_falls_back_on_garbage,
        test_resolve_tender_empty_uses_prepared_dir,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
