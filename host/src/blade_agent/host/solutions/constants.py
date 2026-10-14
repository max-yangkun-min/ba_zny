"""Stable identifiers for platform-required solutions."""

GENERAL_CHAT_SOLUTION_ID = "general_chat"
# 专业设计：一次独立的、要跑很久的委派工作，产出的原型交付后用户还要回去看和继续
# 改，所以它的工作区不能当一次性脚手架清掉（见 _settle_successful_run）。
ELITE_DESIGN_SOLUTION_ID = "elite-design"
BUILTIN_SOLUTION_IDS = frozenset(
    {
        "app-dev",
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
