"""Pure predicates for the session ACLs that share the same semantics.

Project detail access, list filtering and transport error mapping stay with
their existing callers. In particular, sharing never grants ownership.
"""


def is_session_owner(owner_user_id: str | None, user_id: str) -> bool:
    return owner_user_id == user_id


def is_owner_or_shared(owner_user_id: str | None, shared: bool, user_id: str) -> bool:
    """The legacy extra-info ACL and the fast path for ordinary detail reads."""
    from .anonymous import anonymous_session_id

    return is_session_owner(owner_user_id, user_id) or (shared and not anonymous_session_id(user_id))
