from blade_agent.server.routes.agent_board_changes import (
    _branch_protection_allows_only_pr,
)


def test_branch_protection_accepts_gitea_122_missing_force_push_flag() -> None:
    assert _branch_protection_allows_only_pr(
        {
            "branch_name": "main",
            "rule_name": "main",
            "enable_push": False,
            "enable_push_whitelist": False,
            "push_whitelist_usernames": [],
            "push_whitelist_teams": [],
            "push_whitelist_deploy_keys": False,
        }
    )


def test_branch_protection_rejects_enabled_force_push() -> None:
    assert not _branch_protection_allows_only_pr(
        {
            "branch_name": "main",
            "rule_name": "main",
            "enable_push": False,
            "enable_force_push": True,
            "push_whitelist_usernames": [],
            "push_whitelist_teams": [],
            "push_whitelist_deploy_keys": False,
        }
    )
