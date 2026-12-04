"""The lite endpoints stay narrow and never reach the sandbox path.

These tests exist because the value of the lite runtime is that a run does not
pay for preparation it has no environment for. A regression that reintroduced
sandbox resolution here would still answer correctly, so behaviour alone would
not catch it; the assertion is on which helpers were touched.
"""

from __future__ import annotations

from blade_agent.server.routes import lite_runner


def test_lite_services_exclude_environment_sources():
    # Every name here belongs to a source a lite session has no environment for.
    # Dropping them is what keeps the projection identical to the sandbox path
    # while refusing to promise a workspace tree or a browser it does not have.
    assert "workspace_tree" in lite_runner._LITE_DROPPED_SERVICES
    assert "sandbox_agents_md" in lite_runner._LITE_DROPPED_SERVICES
    assert "group_instruction" in lite_runner._LITE_DROPPED_SERVICES
    # Memory and profile are kept: they are the reason this endpoint exists.
    assert "memory_recall" not in lite_runner._LITE_DROPPED_SERVICES
    assert "user_profile" not in lite_runner._LITE_DROPPED_SERVICES


def test_lite_tools_drop_command_execution():
    spec = {
        "tools": [
            {"type": "function", "function": {"name": "Read"}},
            {"type": "function", "function": {"name": "Bash"}},
            {"type": "function", "function": {"name": "code_run"}},
            {"type": "function", "function": {"name": "WebSearch"}},
        ],
        "tool_names": {"Read": "file_ops:Read", "Bash": "bash:Bash", "code_run": "code:run", "WebSearch": "web:WebSearch"},
    }
    tools, names = lite_runner._lite_tools(spec)
    declared = {item["function"]["name"] for item in tools}
    assert declared == {"Read", "WebSearch"}
    assert names == {"Read": "file_ops:Read", "WebSearch": "web:WebSearch"}


def test_lite_tools_drop_resolved_aliases():
    # A tool is blocked by what it resolves to, not only by what it is called.
    # A schema named differently that resolves to Bash would otherwise slip
    # through and offer command execution the environment cannot provide.
    spec = {
        "tools": [{"type": "function", "function": {"name": "shell"}}],
        "tool_names": {"shell": "bash:Bash"},
    }
    tools, _ = lite_runner._lite_tools(spec)
    assert tools == []


def test_lite_tools_keep_lazy_discovery():
    """Lazy search stays available.

    It cannot reach a blocked built-in tool: lazy sources are platform tools
    (``platform:*``), while Bash and the file tools are registry tools the
    session's disable list already removed before the prompt was built. Dropping
    lazy here would only take away the one route the model has to a tool it was
    not told about up front.
    """
    spec = {
        "tools": [{"type": "function", "function": {"name": "lazy_tool_search"}}],
        "tool_names": {"lazy_tool_search": "lazy:search"},
    }
    tools, _ = lite_runner._lite_tools(spec)
    assert [item["function"]["name"] for item in tools] == ["lazy_tool_search"]


def test_unrelated_tool_named_run_is_not_blocked():
    # "code:run" ends in "run". Blocking on the trailing segment alone would
    # silently remove any other tool whose name ends that way, and the model
    # would simply never see it.
    spec = {
        "tools": [{"type": "function", "function": {"name": "run"}}],
        "tool_names": {"run": "reports:run"},
    }
    tools, _ = lite_runner._lite_tools(spec)
    assert [item["function"]["name"] for item in tools] == ["run"]


def test_profile_response_uses_fields_llm_profile_actually_has():
    """The response names come from LLMProfile, not from a guess.

    Reading an attribute the profile does not carry raises at response time,
    turning a working model resolution into a 500. ``provider`` does not exist
    (it is ``backend``) and the endpoint is ``api_base`` (not ``base_url``).
    """
    import dataclasses
    import inspect

    from blade_agent.host.llm.config import LLMProfile

    source = inspect.getsource(lite_runner.resolve_profile)
    names = {field.name for field in dataclasses.fields(LLMProfile)}
    for reported in ("profile.backend", "profile.model", "profile.api_base", "profile.api_key"):
        attribute = reported.split(".", 1)[1]
        assert attribute in names, f"{attribute} is not a field of LLMProfile"
        assert reported in source, f"the endpoint does not report {attribute}"
    for absent in ("profile.provider", "profile.base_url", "profile.reasoning"):
        attribute = absent.split(".", 1)[1]
        assert attribute not in names, f"{attribute} exists on LLMProfile; update this test"
        assert absent not in source, f"the endpoint reads {absent}, which LLMProfile does not have"
