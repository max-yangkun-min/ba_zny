"""Refresh from GitHub; review the resulting diff before committing it."""

import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from server import WRITE_TOOLS, request  # noqa: E402

READ_TOOLS = (
    "get_me", "search_repositories", "get_file_contents", "search_code", "list_branches",
    "list_commits", "get_commit", "list_issues", "search_issues", "issue_read",
    "list_pull_requests", "search_pull_requests", "pull_request_read", "list_releases", "get_latest_release",
)


def refresh(token):
    wanted = set(READ_TOOLS) | WRITE_TOOLS
    found = {}
    params = {}
    while True:
        result = request(token, "tools/list", params)
        for tool in result["tools"]:
            if tool["name"] in wanted:
                found[tool["name"]] = {key: tool[key] for key in ("name", "description", "inputSchema", "annotations") if key in tool}
        if not result.get("nextCursor"):
            break
        params = {"cursor": result["nextCursor"]}
    missing = wanted - found.keys()
    if missing:
        raise ValueError("缺少工具：" + ", ".join(sorted(missing)))
    return [found[name] for name in (*READ_TOOLS, *sorted(WRITE_TOOLS))]


if __name__ == "__main__":
    try:
        result = refresh(os.environ["GITHUB_TOKEN"])
    except Exception:
        # Avoid printing exceptions containing tokens or HTTP response bodies.
        sys.exit("刷新失败：请检查 GITHUB_TOKEN、网络及官方工具清单是否包含全部 25 项。")
    Path(__file__).resolve().parents[1].joinpath("tools.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"已刷新 {len(result)} 项工具，请审核 tools.json 的差异。")
