from blade_agent.server.session_access import SessionAccessHost, SessionAccessHostStore


def test_session_access_host_store_refreshes_per_connection(tmp_path) -> None:
    store = SessionAccessHostStore(tmp_path)
    store.set("s1", SessionAccessHost(scheme="http", host="first.example.com"))
    store.set("s1", SessionAccessHost(scheme="https", host="second.example.com"))

    assert store.get("s1") == SessionAccessHost(
        scheme="https", host="second.example.com"
    )
    assert store.get("another-session") is None
    assert SessionAccessHostStore(tmp_path).get("s1") == store.get("s1")
    store.clear("s1")
    assert SessionAccessHostStore(tmp_path).get("s1") is None
