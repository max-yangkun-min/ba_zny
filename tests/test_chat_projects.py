import pytest
from blade_agent.server.routes.chat_projects import ChatProjectCreate

@pytest.mark.parametrize("value", ["\x00bad", "\x1fbad"])
def test_chat_project_rejects_control_characters(value):
    with pytest.raises(ValueError):
        ChatProjectCreate(name=value)

def test_chat_project_name_is_bounded():
    with pytest.raises(ValueError):
        ChatProjectCreate(name="x" * 81)
