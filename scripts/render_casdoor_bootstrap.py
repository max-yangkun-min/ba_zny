#!/usr/bin/env python3
"""Render Casdoor bootstrap files for first-time startup from environment."""

from __future__ import annotations

import argparse
import json
import os
from copy import deepcopy
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
DEFAULT_APP_CONF_TEMPLATE = ROOT / "casdoor" / "app.conf"
DEFAULT_INIT_DATA_TEMPLATE = ROOT / "casdoor" / "init_data.json"
DEFAULT_OUTPUT_DIR = ROOT / "casdoor" / "rendered"

LARK_PROVIDER = {
    "owner": "admin",
    "name": "provider-lark",
    "displayName": "飞书登录",
    "category": "OAuth",
    "type": "Lark",
    "clientId": "",
    "clientSecret": "",
}

LARK_BLADE_AGENT_BINDING = {
    "name": "provider-lark",
    "canSignUp": True,
    "canSignIn": True,
    "canUnlink": False,
    "prompted": False,
    "alertType": "None",
}

LARK_SKILL_REGISTRY_BINDING = {
    "name": "provider-lark",
    "canSignUp": False,
    "canSignIn": True,
    "canUnlink": False,
    "prompted": False,
    "alertType": "None",
}


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=None)
    parser.add_argument("--machine-ip", default=None)
    parser.add_argument("--enable-lark-login", default=None)
    parser.add_argument("--app-conf-template", type=Path, default=DEFAULT_APP_CONF_TEMPLATE)
    parser.add_argument("--init-data-template", type=Path, default=DEFAULT_INIT_DATA_TEMPLATE)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    return parser.parse_args()


def load_env_file(path: Path | None) -> dict[str, str]:
    if path is None or not path.exists():
        return {}
    values: dict[str, str] = {}
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        values[key.strip()] = value.strip()
    return values


def env_value(name: str, file_env: dict[str, str], cli_value: str | None = None) -> str | None:
    if cli_value is not None:
        return cli_value
    return os.environ.get(name) or file_env.get(name)


def parse_bool(value: str | None, *, default: bool = False) -> bool:
    if value is None:
        return default
    normalized = value.strip().lower()
    if normalized in {"1", "true", "yes", "on"}:
        return True
    if normalized in {"0", "false", "no", "off"}:
        return False
    raise ValueError(f"Invalid boolean value: {value}")


def derive_public_urls(machine_ip: str) -> dict[str, str]:
    return {
        "casdoor": f"http://{machine_ip}:9000",
        "blade_agent": f"http://{machine_ip}:8927",
        "skill_registry": f"http://{machine_ip}:8010",
    }


def render_app_conf(template_text: str, *, casdoor_public_url: str) -> str:
    lines: list[str] = []
    for line in template_text.splitlines():
        if line.startswith("origin = "):
            lines.append(f'origin = "{casdoor_public_url}"')
        elif line.startswith("staticBaseUrl = "):
            lines.append(f'staticBaseUrl = "{casdoor_public_url}"')
        else:
            lines.append(line)
    return "\n".join(lines) + "\n"


def render_init_data(template_data: dict, *, urls: dict[str, str], enable_lark_login: bool) -> dict:
    return render_init_data_with_lark_credentials(
        template_data,
        urls=urls,
        enable_lark_login=enable_lark_login,
        lark_client_id="",
        lark_client_secret="",
    )


def render_init_data_with_lark_credentials(
    template_data: dict,
    *,
    urls: dict[str, str],
    enable_lark_login: bool,
    lark_client_id: str,
    lark_client_secret: str,
) -> dict:
    data = deepcopy(template_data)
    applications = {item["name"]: item for item in data.get("applications", [])}
    organizations = {item["name"]: item for item in data.get("organizations", [])}

    org = organizations["blade-hq"]
    org["websiteUrl"] = urls["blade_agent"]
    org["favicon"] = f'{urls["casdoor"]}/brand/logo.png'
    org["defaultAvatar"] = f'{urls["casdoor"]}/brand/logo.png'
    org["defaultApplication"] = "blade-agent"

    blade_agent = applications["blade-agent"]
    blade_agent["logo"] = f'{urls["casdoor"]}/brand/logo.png'
    blade_agent["homepageUrl"] = urls["blade_agent"]
    blade_agent["redirectUris"] = [f'{urls["blade_agent"]}/api/auth/oauth/casdoor/callback']
    blade_agent["providers"] = [LARK_BLADE_AGENT_BINDING] if enable_lark_login else []

    skill_registry = applications["skill-registry"]
    skill_registry["logo"] = f'{urls["casdoor"]}/brand/logo.png'
    skill_registry["homepageUrl"] = urls["skill_registry"]
    skill_registry["redirectUris"] = [f'{urls["skill_registry"]}/api/auth/oauth/casdoor/callback']
    skill_registry["providers"] = [LARK_SKILL_REGISTRY_BINDING] if enable_lark_login else []

    if enable_lark_login:
        provider = deepcopy(LARK_PROVIDER)
        provider["clientId"] = lark_client_id
        provider["clientSecret"] = lark_client_secret
        data["providers"] = [provider]
    else:
        data["providers"] = []
    return data


def main() -> None:
    args = parse_args()
    file_env = load_env_file(args.env_file)

    machine_ip = env_value("CASDOOR_MACHINE_IP", file_env, args.machine_ip)
    if not machine_ip:
        raise SystemExit("CASDOOR_MACHINE_IP is required for first-time Casdoor bootstrap")
    enable_lark_login = parse_bool(
        env_value("CASDOOR_ENABLE_LARK_LOGIN", file_env, args.enable_lark_login),
        default=False,
    )
    lark_client_id = env_value("lark_client_id", file_env) or ""
    lark_client_secret = env_value("lark_client_secret", file_env) or ""

    urls = derive_public_urls(machine_ip)
    output_dir = args.output_dir
    output_dir.mkdir(parents=True, exist_ok=True)

    app_conf_text = args.app_conf_template.read_text(encoding="utf-8")
    rendered_app_conf = render_app_conf(app_conf_text, casdoor_public_url=urls["casdoor"])
    (output_dir / "app.conf").write_text(rendered_app_conf, encoding="utf-8")

    init_data = json.loads(args.init_data_template.read_text(encoding="utf-8"))
    rendered_init = render_init_data_with_lark_credentials(
        init_data,
        urls=urls,
        enable_lark_login=enable_lark_login,
        lark_client_id=lark_client_id,
        lark_client_secret=lark_client_secret,
    )
    (output_dir / "init_data.json").write_text(
        json.dumps(rendered_init, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )

    summary = {
        "machine_ip": machine_ip,
        "enable_lark_login": enable_lark_login,
        "lark_client_id_configured": bool(lark_client_id),
        "lark_client_secret_configured": bool(lark_client_secret),
        "output_dir": str(output_dir),
        "casdoor_public_url": urls["casdoor"],
        "blade_agent_public_url": urls["blade_agent"],
        "skill_registry_public_url": urls["skill_registry"],
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
