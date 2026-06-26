from blade_agent.host.llm import app_identity


def test_build_app_title_is_ascii_safe_for_local_user(monkeypatch) -> None:
    monkeypatch.delenv("BLADE_AGENT_VERSION", raising=False)
    monkeypatch.setattr(app_identity.getpass, "getuser", lambda: "刘金山")
    monkeypatch.setattr(app_identity.socket, "gethostname", lambda: "工作站")

    title = app_identity.build_app_title()

    title.encode("ascii")
    assert title == "Blade Agent dev (@)"


def test_build_app_title_filters_non_ascii_version(monkeypatch) -> None:
    monkeypatch.setenv("BLADE_AGENT_VERSION", "本地版")

    title = app_identity.build_app_title()

    title.encode("ascii")
    assert title == "Blade Agent"
