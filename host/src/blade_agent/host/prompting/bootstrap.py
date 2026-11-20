"""Compose the application prompt registry once from domain registrars."""

from __future__ import annotations

from blade_agent.host.prompting.registry import PromptRegistry


def build_prompt_registry(
    *,
    agent_name: str = "Blade Agent",
    agent_identity: str = "",
) -> PromptRegistry:
    """Register every built-in contribution and freeze the application registry."""
    from blade_agent.host.prompting.builtin.application_runtime import (
        register_prompt_sections as register_application_runtime_sections,
    )
    from blade_agent.host.prompting.builtin.chat_room import (
        register_prompt_sections as register_chat_room_sections,
    )
    from blade_agent.host.prompting.builtin.channel_context import (
        register_prompt_sections as register_channel_context_sections,
    )
    from blade_agent.host.prompting.builtin.headless import (
        register_prompt_sections as register_headless_sections,
    )
    from blade_agent.host.prompting.builtin.mcp_app_context import (
        register_prompt_sections as register_mcp_app_context_sections,
    )
    from blade_agent.host.prompting.builtin.memory import (
        register_prompt_sections as register_memory_sections,
    )
    from blade_agent.host.prompting.builtin.skill_recommendations import (
        register_prompt_sections as register_skill_recommendations_sections,
    )
    from blade_agent.host.prompting.builtin.connected_computers import (
        register_prompt_sections as register_connected_computers_sections,
    )
    from blade_agent.host.prompting.builtin.connected_phones import (
        register_prompt_sections as register_connected_phones_sections,
    )
    from blade_agent.host.prompting.builtin.connectors import register_prompt_sections as register_connector_sections

    from blade_agent.host.prompting.builtin.platform import (
        register_prompt_sections as register_platform_sections,
    )
    from blade_agent.host.prompting.builtin.runtime import (
        register_prompt_sections as register_runtime_sections,
    )
    from blade_agent.host.prompting.builtin.retired_contexts import (
        register_prompt_sections as register_retired_context_sections,
    )
    from blade_agent.host.prompting.builtin.sandbox_description import (
        register_prompt_sections as register_sandbox_description_sections,
    )
    from blade_agent.host.instructions.prompt_contribution import (
        register_prompt_sections as register_instruction_sections,
    )
    from blade_agent.host.sessions.modes.prompt_contribution import (
        register_prompt_sections as register_mode_sections,
    )
    from blade_agent.host.skills.prompt_contribution import (
        register_prompt_sections as register_skill_sections,
    )
    from blade_agent.host.solutions.prompt_contribution import (
        register_prompt_sections as register_solution_sections,
    )
    from blade_agent.host.tool_host.prompt_contribution import (
        register_prompt_sections as register_tool_sections,
    )

    from blade_agent.host.prompting.builtin.topic_assets import register_prompt_sections as register_topic_assets

    from blade_agent.host.prompting.builtin.scheduled_task import register_prompt_sections as register_scheduled_task

    from blade_agent.host.prompting.builtin.browser_capability import register_prompt_sections as register_browser_capability

    from blade_agent.host.prompting.builtin.imported_history import register_imported_history

    registry = PromptRegistry()
    register_imported_history(registry)
    register_platform_sections(
        registry,
        agent_name=agent_name,
        agent_identity=agent_identity,
    )
    register_solution_sections(registry)
    register_mode_sections(registry)
    register_tool_sections(registry)
    register_skill_sections(registry)
    register_instruction_sections(registry)
    register_runtime_sections(registry)
    register_topic_assets(registry)
    register_connected_computers_sections(registry)
    register_connected_phones_sections(registry)
    register_browser_capability(registry)
    register_connector_sections(registry)
    register_sandbox_description_sections(registry)
    register_retired_context_sections(registry)
    register_application_runtime_sections(registry)
    register_chat_room_sections(registry)
    register_channel_context_sections(registry)
    register_scheduled_task(registry)
    register_mcp_app_context_sections(registry)
    register_memory_sections(registry)
    register_skill_recommendations_sections(registry)
    register_headless_sections(registry)
    return registry.freeze()
