"""The builtin what-can-you-do pitch stays on the settled scope."""

from pathlib import Path

_SKILL = (
    Path(__file__).resolve().parents[1]
    / "builtin"
    / "skills"
    / "what-can-you-do"
    / "SKILL.md"
)

_BANNED = (
    "飞书",
    "邮箱",
    "OA",
    "CRM",
    "工单",
    "上网查资料",
    "开网页",
    "我有自己的浏览器",
    "给我一个入口",
)


def test_what_can_you_do_uses_settled_name_and_scope() -> None:
    text = _SKILL.read_text(encoding="utf-8")
    assert "name: what-can-you-do" in text
    assert "智能模型公共服务平台" in text
    assert "你的名字是 Blade Agent" not in text
    assert "Blade Agent" not in text
    assert "照着说" in text
    assert "Word" in text
    missing = [phrase for phrase in ("文件", "数据分析", "做成软件") if phrase not in text]
    assert not missing, missing
    banned = [phrase for phrase in _BANNED if phrase in text]
    assert not banned, banned
