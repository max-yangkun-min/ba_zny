from __future__ import annotations

from blade_agent.server.auth import UserDB


def test_get_by_ids_returns_requested_users_in_one_batch(user_db: UserDB) -> None:
    alice = user_db.create_oauth_user("alice", user_id="alice")
    bob = user_db.create_oauth_user("bob", user_id="bob")
    user_db.set_display_name("alice", "Alice")

    users = user_db.get_by_ids(["alice", "bob", "alice", "missing"])

    assert set(users) == {"alice", "bob"}
    assert users["alice"].username == alice.username
    assert users["alice"].display_name == "Alice"
    assert users["bob"].username == bob.username
    assert user_db.get_by_ids([]) == {}
