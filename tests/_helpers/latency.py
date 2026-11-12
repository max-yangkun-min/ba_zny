"""Performance fixtures following the production BSS shared-HOME instruction contract."""

from pathlib import Path


def bind_shared_instruction_home(
    engine, monkeypatch, session_id: str, user_id: str
) -> Path:
    runtime = engine._execution_runtime.runtime_for_session(session_id)
    provider = runtime.sandbox.provider
    home = engine.session_manager.local_user_home(user_id)
    (home / ".agents").mkdir(parents=True, exist_ok=True)
    # SandboxServiceProvider exposes these same fields. Instruction discovery
    # still uses LocalInstructionFileSystem against the actual shared files.
    monkeypatch.setattr(provider, "cold_agents_md", lambda: None, raising=False)
    monkeypatch.setattr(provider, "remote_filesystem", True, raising=False)
    monkeypatch.setattr(provider, "_user_home_host_path", home, raising=False)
    return home
