from __future__ import annotations

import importlib.util
import json
from pathlib import Path

from blade_auth_client import AuthConfig


SCRIPT_PATH = (
    Path(__file__).resolve().parents[1]
    / "scripts"
    / "render_casdoor_bootstrap.py"
)


def _load_module():
    spec = importlib.util.spec_from_file_location("render_casdoor_bootstrap", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_render_app_conf_updates_public_urls() -> None:
    module = _load_module()
    template = Path("casdoor/app.conf").read_text(encoding="utf-8")

    rendered = module.render_app_conf(
        template,
        casdoor_public_url="http://192.168.130.24:9000",
    )

    assert 'origin = "http://192.168.130.24:9000"' in rendered
    assert 'staticBaseUrl = "http://192.168.130.24:9000"' in rendered
    assert 'defaultLanguage = "zh"' in rendered


def test_render_init_data_disables_lark_and_renders_urls() -> None:
    module = _load_module()
    template = json.loads(Path("casdoor/init_data.json").read_text(encoding="utf-8"))

    rendered = module.render_init_data(
        template,
        urls=module.derive_public_urls("192.168.130.24"),
        enable_lark_login=False,
    )

    apps = {item["name"]: item for item in rendered["applications"]}
    orgs = {item["name"]: item for item in rendered["organizations"]}

    assert rendered["providers"] == []
    assert apps["blade-agent"]["providers"] == []
    assert apps["blade-agent"]["redirectUris"] == [
        "http://192.168.130.24:8020/api/auth/oauth/casdoor/callback"
    ]
    assert apps["skill-registry"]["providers"] == []
    assert apps["skill-registry"]["redirectUris"] == [
        "http://192.168.130.24:8010/api/auth/oauth/casdoor/callback"
    ]
    assert orgs["blade-hq"]["websiteUrl"] == "http://192.168.130.24:8020"
    assert orgs["blade-hq"]["defaultAvatar"] == "http://192.168.130.24:9000/brand/logo.png"


def test_casdoor_template_keeps_expected_local_callbacks_and_users() -> None:
    template = json.loads(Path("casdoor/init_data.json").read_text(encoding="utf-8"))
    apps = {item["name"]: item for item in template["applications"]}
    users = {(item["owner"], item["name"]): item for item in template["users"]}

    assert apps["blade-agent"]["redirectUris"] == [
        "http://localhost:8020/api/auth/oauth/casdoor/callback"
    ]
    assert apps["skill-registry"]["redirectUris"] == [
        "http://localhost:8010/api/auth/oauth/casdoor/callback"
    ]
    assert users[("blade-hq", "admin")]["password"] == "blade123"
    assert users[("blade-hq", "user")]["password"] == "blade123"


def test_local_oauth_config_targets_shared_local_casdoor() -> None:
    config = AuthConfig.from_yaml("configs/oauth_config.local.yaml")

    assert config.oauth.client_id == "313e69d7a7f2d1bf5506"
    assert config.oauth.client_secret == "4aea83f45fec62a27269f01ccaf338b9"
    assert config.oauth.internal_endpoint == "http://127.0.0.1:19000"
    assert config.oauth.public_endpoint == "http://localhost:19000"
    assert config.cookie.name == "blade_token"


def test_render_init_data_enables_lark_for_both_apps() -> None:
    module = _load_module()
    template = json.loads(Path("casdoor/init_data.json").read_text(encoding="utf-8"))

    rendered = module.render_init_data_with_lark_credentials(
        template,
        urls=module.derive_public_urls("10.0.0.8"),
        enable_lark_login=True,
        lark_client_id="lark-id-demo",
        lark_client_secret="lark-secret-demo",
    )

    apps = {item["name"]: item for item in rendered["applications"]}

    assert rendered["providers"] == [
        {
            **module.LARK_PROVIDER,
            "clientId": "lark-id-demo",
            "clientSecret": "lark-secret-demo",
        }
    ]
    assert apps["blade-agent"]["providers"] == [module.LARK_BLADE_AGENT_BINDING]
    assert apps["skill-registry"]["providers"] == [module.LARK_SKILL_REGISTRY_BINDING]
