from __future__ import annotations



from blade_agent.host.sandbox.git_identity import (
    build_anonymous_git_email,
    normalize_git_user_name,
)


def test_git_identity_is_stable_private_and_user_specific() -> None:
    first = build_anonymous_git_email("internal-user-42")

    assert first == build_anonymous_git_email("internal-user-42")
    assert first != build_anonymous_git_email("internal-user-43")
    assert first.startswith("user-")
    assert first.endswith("@users.noreply.blade.local")
    assert "internal-user-42" not in first


def test_git_user_name_normalization_preserves_unicode_and_removes_controls() -> None:
    assert normalize_git_user_name("  张三\n\t产品经理  ") == "张三 产品经理"
    assert normalize_git_user_name("\0张\x1b\u200b\u202e\ud800三") == "张三"
    assert normalize_git_user_name(" \n\t ") == "Blade User"
    assert normalize_git_user_name("private@example.com") == "Blade User"
