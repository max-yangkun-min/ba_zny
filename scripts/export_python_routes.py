"""Export the routes the Python server still answers, for the API document.

Go owns a growing share of the HTTP surface, but not all of it. The document the
gateway serves has to describe the API a caller can actually reach, and during
the migration that surface belongs to two servers.

This script produces the build artifact that `ba/internal/server` embeds:

    scripts/export_python_routes.py > ba/internal/server/python_routes.json

Two kinds of information, and both matter:

* **Paths and methods** answer "who answers what". Without them the document
  silently drops every Python-owned endpoint the moment Go stops being the
  fallback.
* **`components.schemas`** is FastAPI's request/response models. They are the
  only typed contract this repo has; dropping them leaves `/docs` unable to
  build a request body and schema-based tooling without types. Go routes carry
  no type bindings yet, so their operations stay path-and-method only.
* **`operations`** are FastAPI's own operation objects. Exporting the models
  without the operations that reference them leaks orphan schemas: `$ref`s
  point at definitions no operation uses, and `PATCH /api/scheduled-tasks/{id}`
  loses its request body. The merged document keeps them verbatim for the paths
  Go has not taken over.

Deliberately excluded:

* routes with `include_in_schema=False` (internal endpoints such as the payload
  log API, which AGENTS.md says must not be advertised)
* static assets, the SPA catch-all, Socket.IO and `/api/internal/*`

The output is regenerated whenever Python routes change; CI fails the build when
the checked-in artifact is stale.

Run from the repository root:

    PYTHONPATH=core/src:host/src:server/src uv run python scripts/export_python_routes.py
"""

from __future__ import annotations

import json
import logging
import re
import sys
import tempfile
from collections.abc import Mapping, Sequence
from pathlib import Path

# Paths the API document must leave out even though they are registered: static
# file serving, the app shell, and the embedded transports are not part of the
# integration surface.
_EXCLUDED_PREFIXES = (
    "/static",
    "/assets",
    "/socket.io",
    "/proxy",
    "/app-proxy",
    "/ws",
    "/frontend_config",
    "/api/internal",
    "/internal",
)
_EXCLUDED_PATHS = (
    "/",
    "/index.html",
    "/config.json",
    "/redoc",
    # The client-side routing catch-all: it is not an endpoint, and letting it in
    # would make every unknown path look documented.
    "/{full_path:path}",
)

_METHODS = {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"}

# FastAPI keeps the Starlette converter in `route.path`
# (`/files/{file_path:path}`), while the Go route table spells the same segment
# as `{file_path}`. Without normalizing, the merge sees two different paths and
# publishes both: a duplicate operation, plus a false Python-owned copy of a
# route Go already answers.
_CONVERTER = re.compile(r"\{([^}:]+):[^}]+\}")


def normalize_path(path: str) -> str:
    return _CONVERTER.sub(r"{\1}", path)


def _application_root(app: object) -> object:
    """Walk through ASGI middleware wrappers to the router that owns `routes`."""
    node = app
    seen = 0
    while not hasattr(node, "routes"):
        node = getattr(node, "app", None)
        seen += 1
        if node is None or seen > 50:
            raise RuntimeError("could not find the FastAPI application under its middleware")
    return node


def collect_schemas(app: object) -> dict[str, object]:
    """`components.schemas` from FastAPI's own document.

    Only the models are taken: the operations in that document describe Python
    routes that Go may already have taken over, and mixing those in would
    reinstate stale operations next to the accurate path inventory.
    """
    document = _application_root(app).openapi()  # type: ignore[attr-defined]
    components = document.get("components") or {}
    return dict(components.get("schemas") or {})


def collect_operations(app: object, exported: Mapping[str, Sequence[str]]) -> dict[str, dict[str, object]]:
    """FastAPI's operation objects for the routes being exported.

    Only operations for exported paths are kept, and `x-served-by` is left to
    the Go merge so there is a single place that decides ownership.
    """
    document = _application_root(app).openapi()  # type: ignore[attr-defined]
    operations: dict[str, dict[str, object]] = {}
    for path, spec in (document.get("paths") or {}).items():
        normalized = normalize_path(path)
        if normalized not in exported:
            continue
        kept: dict[str, object] = {}
        for method, operation in (spec or {}).items():
            if method.lower() not in {m.lower() for m in exported[normalized]}:
                continue
            if not isinstance(operation, dict):
                continue
            kept[method.lower()] = operation
        if kept:
            operations[normalized] = kept
    return operations


def collect(app: object) -> dict[str, list[str]]:
    routes: dict[str, list[str]] = {}
    for route in _application_root(app).routes:  # type: ignore[attr-defined]
        path = getattr(route, "path", "")
        methods = getattr(route, "methods", None)
        if not path or not methods:
            continue
        # FastAPI's own visibility flag. `include_in_schema=False` is how this
        # repo marks internal endpoints (payload logs, health, version and the
        # like); publishing them in a document every caller can read would
        # advertise APIs AGENTS.md says must not be publicised.
        if getattr(route, "include_in_schema", True) is False:
            continue
        if path in _EXCLUDED_PATHS or path.startswith(_EXCLUDED_PREFIXES):
            continue
        path = normalize_path(path)
        kept = sorted(method for method in methods if method in _METHODS and method != "OPTIONS")
        if not kept:
            continue
        routes[path] = sorted(set(routes.get(path, [])) | set(kept))
    return dict(sorted(routes.items()))


def _oauth_config_for_build() -> None:
    """Point the app at the example config when nothing else is configured.

    `create_app` loads the OAuth config during construction, and a source
    checkout has no `configs/oauth_config.yaml`. The export only enumerates
    routes, so the mock example is enough; a real deployment path (which does
    have a config) is left untouched.
    """
    import os

    if (os.environ.get("OAUTH_CONFIG_YAML_PATH") or "").strip():
        return
    # The mock config is the one that needs no reachable provider
    # (`oauth.mock: true`), so enumerating routes works offline.
    candidate = Path(__file__).resolve().parents[1] / "configs" / "oauth_config.mock.yaml"
    if candidate.is_file():
        os.environ["OAUTH_CONFIG_YAML_PATH"] = str(candidate)


def _enable_sharing_for_export() -> None:
    """Register the sharing routes so their typed declarations get exported.

    `BLADE_PUBLIC_SHARING` decides at startup whether those routes exist, so a
    export taken with it off would have no `CreateShareRequest` and the generated
    document could not describe the request body for creating a share. The
    runtime switch still decides whether they are published; this only makes the
    declarations available.
    """
    import os

    os.environ["BLADE_PUBLIC_SHARING"] = "true"


def main() -> int:
    logging.disable(logging.INFO)
    _oauth_config_for_build()
    _enable_sharing_for_export()
    with tempfile.TemporaryDirectory() as directory:
        workspace = Path(directory) / "workspace"
        workspace.mkdir()
        from blade_agent.server.app import create_app

        app = create_app(workspace=workspace)
        routes = collect(app)
        # This contract is registered only on the export application. The
        # live Python router never matches POST /api/sessions.
        from blade_agent.server.routes.go_schema import export_only_router

        _application_root(app).include_router(export_only_router)
        schemas = collect_schemas(app)
        operations = collect_operations(app, collect(app))
    json.dump(
        {"routes": routes, "schemas": schemas, "operations": operations},
        sys.stdout,
        ensure_ascii=False,
        indent=1,
        sort_keys=True,
    )
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
