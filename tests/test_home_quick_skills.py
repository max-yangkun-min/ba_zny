from fastapi import FastAPI
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.auth import UserDB
from blade_agent.server.routes import home_quick_skills


def test_legacy_personal_shortcuts_and_restore(user_db: UserDB) -> None:
    app = FastAPI()
    app.include_router(home_quick_skills.router)
    app.dependency_overrides[deps.get_current_user_id] = lambda: "alice"
    app.dependency_overrides[deps.get_user_db] = lambda: user_db
    user_db.set_preference("alice", "home.quick_skills.personal", '["org/old"]')
    user_db.set_preference("bob", "home.quick_skills.personal", '["org/bob"]')
    path = "/api/home/quick-skills"

    with TestClient(app) as client:
        assert client.get(path).json() == {"personal": ["org/old"]}
        assert client.put(path, json={"skill_ids": ["org/one", "org/one"]}).status_code == 422
        twelve = [f"org/{i}" for i in range(12)]
        assert client.put(path, json={"skill_ids": twelve}).json() == {"personal": twelve}
        assert client.put(path, json={"skill_ids": [*twelve, "org/extra"]}).status_code == 422
        assert client.put(path, json={"skill_ids": ["org/new"]}).json() == {"personal": ["org/new"]}
        assert client.get(path).json() == {"personal": ["org/new"]}
        assert client.put(path, json={"skill_ids": None}).json() == {"personal": None}
        assert client.get(path).json() == {"personal": None}
        assert user_db.get_preference("bob", "home.quick_skills.personal") == '["org/bob"]'
