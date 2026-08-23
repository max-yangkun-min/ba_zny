"""测试两阶段会话搜索：标题命中 + 历史消息内容扫描。"""

from __future__ import annotations

import json
from pathlib import Path

from blade_agent.host.sessions import SessionIndex
from blade_agent.host.sessions._session_search import (
    CONTENT_SCAN_CANDIDATE_CAP,
    normalize_query,
    search_sessions,
)


def _new_workspace(tmp_path: Path) -> Path:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return workspace


def _make_index(workspace: Path) -> SessionIndex:
    return SessionIndex(workspace)


def _write_history(
    workspace: Path,
    session_id: str,
    *messages: tuple[str, str],
) -> None:
    """messages 形如 [(role, text), ...]，写到 .blade/history/session.jsonl。"""
    history_dir = workspace / session_id / ".blade" / "history"
    history_dir.mkdir(parents=True, exist_ok=True)
    path = history_dir / "session.jsonl"
    lines = []
    lines.append(json.dumps({"kind": "session_header", "id": session_id}))
    for role, text in messages:
        lines.append(
            json.dumps(
                {
                    "kind": "message",
                    "message": {"role": role, "content": text},
                }
            )
        )
    path.write_text("\n".join(lines) + "\n", encoding="utf-8")


def test_normalize_query_strips_and_clamps() -> None:
    assert normalize_query(None) == ""
    assert normalize_query("") == ""
    assert normalize_query("   ") == ""
    assert normalize_query("  hello ") == "hello"
    assert len(normalize_query("a" * 500)) == 200


def test_search_finds_session_by_title(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "财报关账流程", user_id="u1")
    index.create("s2", "无关对话", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="关账",
        limit=20,
        offset=0,
    )

    assert [hit.info.id for hit in result.hits] == ["s1"]
    assert result.total == 1
    assert result.content_match_truncated is False


def test_search_is_case_insensitive_for_title(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "Quarterly Review", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="quarterly",
        limit=20,
        offset=0,
    )
    assert [hit.info.id for hit in result.hits] == ["s1"]


def test_search_finds_session_only_by_message_content(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "无关标题", user_id="u1")
    _write_history(
        workspace,
        "s1",
        ("user", "请帮我看一下增值税税率"),
        ("assistant", "好的"),
    )

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )

    assert [hit.info.id for hit in result.hits] == ["s1"]
    # 标题没命中，total 仅来自内容扫描。
    assert result.total == 1
    # 命中片段含关键词、含 role。
    hit = result.hits[0]
    assert hit.match.field == "content"
    assert hit.match.snippet is not None
    assert "增值税" in hit.match.snippet.text
    assert hit.match.snippet.role == "user"


def test_search_ignores_generated_context_content(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "无关标题", user_id="u1")
    history_dir = workspace / "s1" / ".blade" / "history"
    history_dir.mkdir(parents=True, exist_ok=True)
    (history_dir / "session.jsonl").write_text(
        "\n".join(
            [
                json.dumps({"kind": "session_header", "id": "s1"}),
                json.dumps(
                    {
                        "kind": "context",
                        "message": {
                            "role": "user",
                            "content": "runtime-context-only-keyword",
                        },
                    }
                ),
                json.dumps(
                    {
                        "kind": "message",
                        "message": {"role": "user", "content": "请帮我核对合同"},
                    }
                ),
            ]
        )
        + "\n",
        encoding="utf-8",
    )

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="runtime-context-only-keyword",
        limit=20,
        offset=0,
    )

    assert result.hits == []
    assert result.total == 0


def test_search_title_hits_carry_title_snippet(tmp_path: Path) -> None:
    """标题命中也产出 snippet（来自 intent），让前端列表项有一行
    ``…关键词…`` 兜底——即使标题被 truncate 把关键词砍掉，snippet 行
    依然直接展示高亮。role 用约定字符串 'title' 区分。"""
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "增值税申报", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )

    hit = result.hits[0]
    assert hit.match.field == "title"
    assert hit.match.snippet is not None
    assert "增值税" in hit.match.snippet.text
    assert hit.match.snippet.role == "title"


def test_search_snippet_collapses_whitespace_and_truncates(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("s1", "无关", user_id="u1")
    long_text = ("前文" * 100) + " 增值税  " + ("后文" * 100)
    _write_history(workspace, "s1", ("user", long_text))

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )

    snippet = result.hits[0].match.snippet
    assert snippet is not None
    text = snippet.text
    assert "增值税" in text
    # 两端应有省略号（窗口截断）。
    assert text.startswith("…") and text.endswith("…")
    # 多余空白已塌缩。
    assert "  " not in text


def test_search_combines_title_and_content_hits(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("title-hit", "增值税计算", user_id="u1")
    index.create("content-hit", "另一个话题", user_id="u1")
    _write_history(workspace, "content-hit", ("user", "需要算一下增值税"))
    index.create("nope", "完全无关", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )

    ids = [hit.info.id for hit in result.hits]
    assert set(ids) == {"title-hit", "content-hit"}
    # 标题命中排在内容命中之前。
    assert ids.index("title-hit") < ids.index("content-hit")
    assert result.total == 2


def test_search_other_user_sessions_excluded(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("mine", "增值税", user_id="alice")
    index.create("other", "增值税", user_id="bob")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="alice",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )

    assert [hit.info.id for hit in result.hits] == ["mine"]


def test_search_paginates_across_title_and_content(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    # 3 个标题命中
    for i in range(3):
        index.create(f"title-{i}", f"关账 #{i}", user_id="u1")
    # 2 个内容命中
    for i in range(2):
        sid = f"content-{i}"
        index.create(sid, "占位", user_id="u1")
        _write_history(workspace, sid, ("user", "聊聊关账"))

    page_one = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="关账",
        limit=2,
        offset=0,
    )
    page_two = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="关账",
        limit=2,
        offset=2,
    )
    page_three = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="关账",
        limit=2,
        offset=4,
    )

    seen = [hit.info.id for hit in page_one.hits + page_two.hits + page_three.hits]
    assert len(seen) == 5
    assert len(set(seen)) == 5  # 无重复
    assert page_one.total == 5
    assert page_two.total == 5


def test_search_skips_sessions_without_history_file(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    index.create("no-history", "无关", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="增值税",
        limit=20,
        offset=0,
    )
    assert [hit.info for hit in result.hits] == []
    assert result.total == 0


def test_search_truncated_flag_set_when_candidate_cap_exceeded(tmp_path: Path) -> None:
    workspace = _new_workspace(tmp_path)
    index = _make_index(workspace)
    # 创建 cap+5 个不命中标题的会话，且都不命中内容。
    total_candidates = CONTENT_SCAN_CANDIDATE_CAP + 5
    for i in range(total_candidates):
        index.create(f"s-{i:04d}", "boring", user_id="u1")

    result = search_sessions(
        workspace=workspace,
        index=index,
        user_id="u1",
        template_id_prefix=None,
        q="needle",
        limit=20,
        offset=0,
    )
    assert [hit.info for hit in result.hits] == []
    assert result.content_match_truncated is True
