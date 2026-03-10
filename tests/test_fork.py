from blade_agent.core.executor.fork import _build_summary_message


def test_build_summary_message_omits_empty_context_and_plan() -> None:
    result = _build_summary_message(
        "agent_env/开发环境配置",
        "为新员工配置开发环境",
        "",
        [],
    )

    assert "# 上下文" not in result
    assert "No prior operations." not in result
    assert "## 计划" not in result
    assert "# 你的任务" in result
    assert "## 任务说明" in result


def test_build_summary_message_includes_tool_summaries_in_chinese() -> None:
    result = _build_summary_message(
        "agent_env/开发环境配置",
        "执行环境配置",
        "",
        [
            {
                "tool_name": "Agent",
                "arguments": '{"skill_id":"账号开通"}',
                "result_file": ".agent/fork_ctx/开发环境配置/001_Agent.txt",
            },
            {
                "tool_name": "Bash",
                "arguments": '{"command":"ls -la"}',
                "result_file": ".agent/fork_ctx/开发环境配置/002_Bash.txt",
            },
        ],
    )

    assert "# 上下文" in result
    assert "## 已完成的技能" in result
    assert "## 其他工具调用" in result
    assert "[账号开通] 已完成" in result
    assert "结果文件：`.agent/fork_ctx/开发环境配置/002_Bash.txt`" in result


def test_build_summary_message_includes_plan_only_when_present() -> None:
    result = _build_summary_message(
        "agent_env/开发环境配置",
        "",
        "- [ ] 创建账号\n- [ ] 配置工具链",
        [],
    )

    assert "## 计划" in result
    assert "- [ ] 创建账号" in result
