"""Mode-owned System Section contribution."""

from blade_agent.host.prompting.registry import PromptRegistry


def register_prompt_sections(registry: PromptRegistry) -> None:
    registry.section(
        name="mode:current",
        order=400,
        render=lambda context: context.mode.prompt,
    )
