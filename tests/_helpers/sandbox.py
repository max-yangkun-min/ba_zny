"""Sandbox fixtures for tests that do not exercise the BSS integration."""

from blade_agent.host.sandbox.sandbox_service_provider import SandboxServiceProvider


def use_bss_sandbox_for_test(engine, session_id: str) -> SandboxServiceProvider:
    """Install a non-networked BSS provider for tests of BSS runtime binding."""
    session = engine.session_manager.index.get(session_id)
    if session is None or not session.user_id:
        raise ValueError("BSS test sessions need a user ID")
    provider = SandboxServiceProvider(
        object(),
        user_id=session.user_id,
        session_id=session_id,
        workspace_root=engine.session_manager.sandbox_workspace_for_session(session_id),
        workspace_path=engine.session_manager.workspace_display_path(session_id),
        session_skill_root=engine.session_manager.sandbox_skill_root(session_id),
    )
    engine._execution_runtime.register_sandbox_provider(session_id, provider)
    return provider
