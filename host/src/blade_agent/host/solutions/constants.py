"""Stable identifiers for platform-required solutions."""

GENERAL_CHAT_SOLUTION_ID = "general_chat"
BUILTIN_SOLUTION_IDS = frozenset(
    {
        "app-dev",
        "elite-design",
        GENERAL_CHAT_SOLUTION_ID,
        "multica",
        "night_build",
        "skill_editor",
        "smart_bid",
        "solution_generate",
    }
)
REQUIRED_BUILTIN_SOLUTION_IDS = frozenset({GENERAL_CHAT_SOLUTION_ID})


def build_biz_role_owner(solution_id: str | None, biz_role_id: str | None) -> str | None:
    """Return the memory owner for a real business role.

    The default role in general_chat packages the ordinary assistant prompt;
    it is not a product-specific memory scope.
    """
    if not solution_id or not biz_role_id or solution_id == GENERAL_CHAT_SOLUTION_ID:
        return None
    return f"solution:{solution_id}/biz_role:{biz_role_id}"
