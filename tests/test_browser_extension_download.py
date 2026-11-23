"""The browser extension ZIP remains available through the Python API."""

import io
import zipfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from blade_agent.server import deps
from blade_agent.server.app import create_app
from blade_agent.server.auth_setup import get_auth
from blade_auth_client import CasdoorClaims


@pytest.mark.usefixtures("offline_app_runtime")
def test_extension_zip_download(tmp_path: Path) -> None:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    app = create_app(workspace=workspace)
    user = deps.get_user_db().ensure_casdoor_user("sub-browser", "browser-user")
    plaintext = get_auth()._pat.issue(CasdoorClaims(sub=user.id, preferred_username=user.username))
    deps.get_api_key_store().create_with_plaintext(user.id, "test", plaintext)
    resp = TestClient(app).get(
        "/api/browser/extension.zip",
        headers={"Authorization": f"Bearer {plaintext}"},
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/zip"
    with zipfile.ZipFile(io.BytesIO(resp.content)) as archive:
        names = archive.namelist()
    assert "blade-browser-extension/manifest.json" in names
    assert "blade-browser-extension/background.js" in names
