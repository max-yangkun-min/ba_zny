"""Thin async wrapper around the Gitea REST API (v1).

All methods accept *base_url* (``http://host:3000``) and *token* (PAT)
explicitly so the caller can resolve them from the user's env bucket at
call-time.
"""

from __future__ import annotations

import logging
from dataclasses import dataclass

import httpx

logger = logging.getLogger(__name__)

_TIMEOUT = 15.0


@dataclass(frozen=True)
class GiteaLabel:
    id: int
    name: str
    color: str
    exclusive: bool


@dataclass(frozen=True)
class GiteaIssue:
    number: int
    title: str
    body: str
    state: str  # "open" | "closed"
    labels: list[GiteaLabel]


class GiteaError(Exception):
    def __init__(self, status: int, detail: str) -> None:
        self.status = status
        super().__init__(f"Gitea API {status}: {detail}")


def _headers(token: str) -> dict[str, str]:
    return {
        "Authorization": f"token {token}",
        "Content-Type": "application/json",
        "Accept": "application/json",
    }


def _parse_label(raw: dict) -> GiteaLabel:
    return GiteaLabel(
        id=raw["id"],
        name=raw["name"],
        color=raw.get("color", ""),
        exclusive=raw.get("exclusive", False),
    )


def _parse_issue(raw: dict) -> GiteaIssue:
    return GiteaIssue(
        number=raw["number"],
        title=raw["title"],
        body=raw.get("body") or "",
        state=raw["state"],
        labels=[_parse_label(lb) for lb in raw.get("labels") or []],
    )


# ── Repo ───────────────────────────────────────────────────────────────────


async def create_repo(
    base_url: str,
    token: str,
    *,
    name: str,
    description: str = "",
    private: bool = True,
) -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.post(
            f"{base_url}/api/v1/user/repos",
            headers=_headers(token),
            json={"name": name, "description": description, "private": private, "auto_init": False},
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return resp.json()


# ── Labels ─────────────────────────────────────────────────────────────────


async def create_label(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    *,
    name: str,
    color: str,
    exclusive: bool = False,
    description: str = "",
) -> GiteaLabel:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.post(
            f"{base_url}/api/v1/repos/{owner}/{repo}/labels",
            headers=_headers(token),
            json={"name": name, "color": color, "exclusive": exclusive, "description": description},
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return _parse_label(resp.json())


async def list_labels(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
) -> list[GiteaLabel]:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.get(
            f"{base_url}/api/v1/repos/{owner}/{repo}/labels",
            headers=_headers(token),
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return [_parse_label(lb) for lb in resp.json()]


_STATUS_LABELS: list[tuple[str, str, str]] = [
    # (name, color, description)
    ("status/unassigned", "#E0E0E0", "待分配"),
    ("status/todo", "#FFF3CD", "待开始"),
    ("status/in-progress", "#D1ECF1", "进行中"),
    ("status/in-review", "#D4EDDA", "审核中"),
    ("status/done", "#C3E6CB", "已完成"),
]


async def ensure_board_labels(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
) -> list[GiteaLabel]:
    """Create status labels if they don't already exist."""
    existing = await list_labels(base_url, token, owner, repo)
    existing_names = {lb.name for lb in existing}
    created: list[GiteaLabel] = []
    for name, color, description in _STATUS_LABELS:
        if name in existing_names:
            created.append(next(lb for lb in existing if lb.name == name))
        else:
            lb = await create_label(base_url, token, owner, repo, name=name, color=color, exclusive=True, description=description)
            created.append(lb)
    return created


async def ensure_agent_label(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    agent_name: str,
) -> GiteaLabel:
    """Ensure an agent/* label exists, create if missing."""
    label_name = f"agent/{agent_name}"
    existing = await list_labels(base_url, token, owner, repo)
    for lb in existing:
        if lb.name == label_name:
            return lb
    return await create_label(base_url, token, owner, repo, name=label_name, color="#6366F1", exclusive=True, description=agent_name)


# ── Issues ─────────────────────────────────────────────────────────────────


async def list_issues(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    *,
    state: str = "open",
) -> list[GiteaIssue]:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.get(
            f"{base_url}/api/v1/repos/{owner}/{repo}/issues",
            headers=_headers(token),
            params={"state": state, "type": "issues", "limit": 50},
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return [_parse_issue(item) for item in resp.json()]


async def create_issue(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    *,
    title: str,
    body: str = "",
    label_ids: list[int] | None = None,
) -> GiteaIssue:
    payload: dict = {"title": title, "body": body}
    if label_ids:
        payload["labels"] = label_ids
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.post(
            f"{base_url}/api/v1/repos/{owner}/{repo}/issues",
            headers=_headers(token),
            json=payload,
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return _parse_issue(resp.json())


async def update_issue(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    index: int,
    *,
    title: str | None = None,
    body: str | None = None,
    state: str | None = None,
) -> GiteaIssue:
    payload: dict = {}
    if title is not None:
        payload["title"] = title
    if body is not None:
        payload["body"] = body
    if state is not None:
        payload["state"] = state
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.patch(
            f"{base_url}/api/v1/repos/{owner}/{repo}/issues/{index}",
            headers=_headers(token),
            json=payload,
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return _parse_issue(resp.json())


async def add_issue_labels(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    index: int,
    label_ids: list[int],
) -> list[GiteaLabel]:
    """Add labels to an issue. For scoped/exclusive labels, Gitea auto-removes the old one."""
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.post(
            f"{base_url}/api/v1/repos/{owner}/{repo}/issues/{index}/labels",
            headers=_headers(token),
            json={"labels": label_ids},
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return [_parse_label(lb) for lb in resp.json()]


async def create_webhook(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    *,
    target_url: str,
) -> dict:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.post(
            f"{base_url}/api/v1/repos/{owner}/{repo}/hooks",
            headers=_headers(token),
            json={
                "type": "gitea",
                "active": True,
                "events": ["issues", "issue_label"],
                "config": {"url": target_url, "content_type": "json"},
            },
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return resp.json()


async def list_webhooks(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
) -> list[dict]:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.get(
            f"{base_url}/api/v1/repos/{owner}/{repo}/hooks",
            headers=_headers(token),
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return resp.json()


async def get_issue(
    base_url: str,
    token: str,
    owner: str,
    repo: str,
    index: int,
) -> GiteaIssue:
    async with httpx.AsyncClient(timeout=_TIMEOUT) as client:
        resp = await client.get(
            f"{base_url}/api/v1/repos/{owner}/{repo}/issues/{index}",
            headers=_headers(token),
        )
    if resp.status_code >= 400:
        raise GiteaError(resp.status_code, resp.text)
    return _parse_issue(resp.json())
