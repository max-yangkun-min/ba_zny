"""Remote scenario resource helpers for skill registry."""

from __future__ import annotations

import logging

import httpx

from ..llm.config import get_ssl_verify
from .registry_url import registry_enabled

logger = logging.getLogger(__name__)


def _normalize_preview_urls(raw_value: object) -> list[dict[str, str]]:
    if not isinstance(raw_value, list):
        return []
    normalized: list[dict[str, str]] = []
    seen: set[tuple[str, str]] = set()
    for item in raw_value:
        if not isinstance(item, dict):
            continue
        name = str(item.get("name", "")).strip()
        url = str(item.get("url", "")).strip()
        if not name or not url:
            continue
        key = (name, url)
        if key in seen:
            continue
        seen.add(key)
        normalized.append({"name": name, "url": url})
    return normalized


def _normalize_skill_ids(raw_value: object) -> list[str]:
    if not isinstance(raw_value, list):
        return []
    normalized: list[str] = []
    seen: set[str] = set()
    for item in raw_value:
        if not isinstance(item, str):
            continue
        value = item.strip()
        if not value or value in seen:
            continue
        seen.add(value)
        normalized.append(value)
    return normalized


def normalize_scenario_resource(item: object) -> dict[str, object] | None:
    if not isinstance(item, dict):
        return None
    config = item.get("config")
    if not isinstance(config, dict):
        config = {}
    extra = item.get("extra")
    if not isinstance(extra, dict):
        extra = {}
    scenario_config = config.get("scenario")
    if not isinstance(scenario_config, dict):
        scenario_config = {}

    resource_id = str(item.get("id", "")).strip()
    resource_name = str(item.get("name", "")).strip()
    name = str(
        scenario_config.get("name")
        or config.get("name")
        or item.get("title")
        or item.get("name")
        or ""
    ).strip()
    if not name:
        return None

    prompt_template = str(
        config.get("prompt_template") or config.get("promptTemplate") or config.get("template") or ""
    ).strip()
    skills = _normalize_skill_ids(config.get("skills"))
    if not skills:
        skills = _normalize_skill_ids(extra.get("skills"))
    preview_urls = _normalize_preview_urls(
        config.get("preview_urls") or config.get("previewUrls") or config.get("urls")
    )
    init_script = str(config.get("init_script") or config.get("initScript") or "").strip()
    icon = str(scenario_config.get("icon") or config.get("icon") or "").strip()
    description = str(item.get("description", "")).strip()

    return {
        "resource_id": resource_id,
        "resource_name": resource_name,
        "name": name,
        "description": description,
        "prompt_template": prompt_template,
        "skills": skills,
        "preview_urls": preview_urls,
        "init_script": init_script,
        "icon": icon,
        "raw": item,
    }


def list_remote_scenario_resources(
    registry_url: str,
    token: str | None,
    *,
    limit: int = 500,
) -> list[dict[str, object]]:
    if not registry_enabled(registry_url) or not token:
        return []
    params = {"type": "scenario", "limit": str(max(1, min(limit, 2000))), "offset": "0"}
    try:
        response = httpx.get(
            f"{registry_url}/api/me/resources",
            params=params,
            headers={"Authorization": f"Bearer {token}"},
            timeout=10,
            verify=get_ssl_verify(),
        )
        response.raise_for_status()
        data = response.json()
    except Exception as exc:
        logger.warning("list_remote_scenario_resources failed: %s %s", type(exc).__name__, exc)
        return []

    items: list[object]
    if isinstance(data, dict):
        raw_items = data.get("items")
        if isinstance(raw_items, list):
            items = raw_items
        else:
            items = []
    elif isinstance(data, list):
        items = data
    else:
        items = []

    normalized: list[dict[str, object]] = []
    for item in items:
        parsed = normalize_scenario_resource(item)
        if parsed is None:
            continue
        normalized.append(parsed)
    return normalized
