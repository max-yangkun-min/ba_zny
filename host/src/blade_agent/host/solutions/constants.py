"""Stable identifiers for platform-required solutions."""

GENERAL_CHAT_SOLUTION_ID = "general_chat"
ELITE_DESIGN_SOLUTION_ID = "elite-design"
BUILTIN_SOLUTION_IDS = frozenset(
    {
        "app-dev",
        "connector_generate",
        ELITE_DESIGN_SOLUTION_ID,
        GENERAL_CHAT_SOLUTION_ID,
        "night_build",
        "scheduled_tasks",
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
