"""同组织可指派用户解析。

两条数据源，统一落到本地 ``users.org_id``，再按「同一非空组织」过滤：

* **mock 模式**：从 ``oauth_config`` 的 ``mock_users[].properties.org_id`` 读
  （blade-auth-client 的 ``MockUserConfig`` 保留 ``properties`` 字段）。
* **真实模式**：用调用者自己的令牌查 bo 的 ``/api/v1/me/org/members``
  （``OrgClient.my_members``），返回「我同组织的人」并顺手把 org 落库。

语义：org_id 为空 = 未归属；**空组织与空组织不算同一个组织**，未归属的人互相看不到。
bo 不可达 / 令牌被拒 / 用户未归属时优雅返回 ``None``，由调用方走回落。
"""

from __future__ import annotations

import logging
from typing import Any

from blade_agent.server.auth import User, UserDB

log = logging.getLogger(__name__)


def _view(u: User) -> dict[str, Any]:
    return {
        "id": u.id,
        "username": u.username,
        "display_name": u.display_name,
        "avatar_url": u.avatar_url,
    }


def sync_mock_org_ids(user_db: UserDB, auth: Any) -> None:
    """mock 模式：把 mock_users 的 ``properties.org_id`` **全量对账**进本地 users 表。

    对账（而非只增）：mock 配置就是这批用户 org 的唯一来源，所以每个 mock 用户都
    纳入映射——没写 org 的显式置空。这样在配置里去掉某人的 org 后（重启重读配置），
    本地残留的旧 org_id 会被清掉，不会一直挂着。``set_org_ids`` 只写有变化的行，幂等。

    注意：配置是服务启动时解析一次的（``auth.config.oauth.mock_users`` 是启动快照），
    改了 ``oauth_config.yaml`` 需重启后端才会生效。
    """
    mock_users = getattr(getattr(auth, "config", None), "oauth", None)
    mock_users = getattr(mock_users, "mock_users", None) or []
    mapping: dict[str, str] = {}
    for mu in mock_users:
        props = getattr(mu, "properties", None) or {}
        mapping[mu.sub] = str(props.get("org_id", "") or "").strip()
    if mapping:
        user_db.set_org_ids(mapping)


def same_org_users(user_db: UserDB, my_org: str) -> list[dict[str, Any]]:
    """同一「非空」组织的用户（含调用者自己，与旧的全量口径一致，便于自指派）。
    my_org 为空 → 返回空列表（未归属者看不到任何人）。"""
    my_org = (my_org or "").strip()
    if not my_org:
        return []
    return [
        _view(u)
        for u in user_db.list_users()
        if (u.org_id or "").strip() == my_org
    ]


async def fetch_bo_roster(auth: Any, token: str) -> Any | None:
    """真实模式：用调用者令牌查 bo「我同组织的人」。失败/未归属返回 None。"""
    if not token:
        return None
    try:
        from blade_auth_client import OrgClient
    except Exception:  # noqa: BLE001 — 老版本 client 无 org 支持
        return None
    base_url = getattr(getattr(getattr(auth, "config", None), "oauth", None), "internal_endpoint", "")
    if not base_url:
        return None
    client = OrgClient(base_url.rstrip("/"))
    try:
        return await client.my_members(token)
    except Exception as exc:  # noqa: BLE001 — InvalidToken/AuthError/网络 → 回落
        log.debug("bo org roster fetch failed: %s", exc)
        return None


def provision_roster_users(user_db: UserDB, roster: Any, caller_id: str = "") -> None:
    """把 bo 花名册里的人补建成本地用户，再落 org_id。

    为什么必须补建：``assignable-users`` 在真实模式下直接返回 bo 的花名册，而加成员、
    建项目带成员这些入口都用本地 ``users`` 表校验。同事只要没登录过 blade-agent，
    本地就没有行——于是界面上明明列得出来，一点「添加」却报「用户不存在」。

    补建走登录同一条路径 ``ensure_casdoor_user``（bo 的 member id 就是 casdoor sub），
    它会连 ``oauth_accounts`` 链接一起写。所以这个人日后真的登录时，
    ``find_or_create_oauth_user_with_result`` 会通过这条链接命中同一行、复用同一个
    user_id，已经建立的项目成员关系不会断，也不会多出一个重复身份。
    **不要改成只插 users 行**：那样登录时 ``preferred_user_id`` 会因为 id 已被占用而
    落空，本人会拿到一个全新 id，先前加进项目的那行就成了孤儿。

    幂等：已存在的人只会被刷新 org_id。
    """
    if roster is None or not getattr(roster, "org_id", ""):
        return
    for m in getattr(roster, "items", None) or []:
        if not m.id:
            continue
        if user_db.get_by_id(m.id) is None:
            try:
                user_db.ensure_casdoor_user(m.id, m.username or m.id, m.avatar_url or None)
            except Exception as exc:  # noqa: BLE001 — 单个人补建失败不该毁掉整张花名册
                log.warning("provision roster user %s failed: %s", m.id, exc)
    org_by_id = {m.id: roster.org_id for m in (roster.items or [])}
    if caller_id:
        # 调用者不一定出现在自己的花名册里，但他的 org 同样以这次结果为准。
        org_by_id[caller_id] = roster.org_id
    user_db.set_org_ids(org_by_id)
