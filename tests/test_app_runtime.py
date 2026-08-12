from __future__ import annotations

import io
import zipfile

from blade_agent.server.app_runtime import analytics_script, inject_analytics_into_archive


def _archive(files: dict[str, str]) -> bytes:
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return output.getvalue()


def test_analytics_script_is_framework_agnostic_and_fail_open() -> None:
    script = analytics_script(endpoint="https://blade.example.com", app_id="blade-app-demo")
    assert 'data-blade-app-analytics="v1"' in script
    assert "/api/app-runtime/v1/events" in script
    assert "sendBeacon" in script
    assert "pushState" in script
    assert 'schema:"blade.app_runtime.event.v1"' in script
    assert "globalThis.crypto?.randomUUID?.()" in script
    assert "credentials:\"omit\"" in script


def test_inject_analytics_into_html_archive_only() -> None:
    source = _archive({
        "app/index.html": "<html><body><main>demo</main></body></html>",
        "app/src/main.tsx": "export const value = 1",
    })
    packaged = inject_analytics_into_archive(
        source,
        endpoint="https://blade.example.com",
        app_id="blade-app-demo",
    )
    with zipfile.ZipFile(io.BytesIO(packaged)) as archive:
        html = archive.read("app/index.html").decode()
        source_code = archive.read("app/src/main.tsx").decode()
    assert html.count('data-blade-app-analytics="v1"') == 1
    assert "export const value = 1" == source_code
