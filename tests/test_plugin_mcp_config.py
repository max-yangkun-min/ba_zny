"""Regression boundaries for portable MCP descriptors and credential references."""

import json

from blade_agent.host.resources.plugin_mcp import expand_plugin_value, load_plugin_mcp


def write_mcp(root, servers, auth=None):
    (root / "mcp.json").write_text(json.dumps({
        "$schema": "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        "mcpServers": servers,
    }))
    if auth is not None:
        directory = root / "cn.com.bladeai.agent"
        directory.mkdir(exist_ok=True)
        (directory / "mcp-auth.json").write_text(json.dumps({"mcpServers": auth}))


def test_literal_headers_and_runtime_references_remain_separate(tmp_path, monkeypatch):
    monkeypatch.setenv("PRIVATE_TOKEN", "must-not-be-read-by-host")
    write_mcp(tmp_path, {"crm/main": {
        "type": "streamable-http", "url": "https://example.com/mcp",
        "headers": {"X-Example": "env:PRIVATE_TOKEN", "X-Literal": "${PRIVATE_TOKEN}"},
    }}, {"crm/main": {"bearer_token_env_var": "PRIVATE_TOKEN"}})
    result = load_plugin_mcp(tmp_path)
    assert not result.error and not result.errors
    server = result.servers["crm/main"]
    assert server.config["headers"]["X-Example"] == "env:PRIVATE_TOKEN"
    assert server.auth == {"bearer_token_env_var": "PRIVATE_TOKEN"}
    assert "must-not-be-read-by-host" not in repr(result)


def test_invalid_server_and_auth_do_not_hide_other_servers(tmp_path):
    write_mcp(tmp_path, {
        "valid": {"type": "streamable-http", "url": "http://127.1.2.3/mcp"},
        "duplicate": {"type": "streamable-http", "url": "https://example.com/mcp", "headers": {"authorization": "public"}},
        "invalid": {"type": "stdio", "command": "python -c hello"},
        "blank": {"type": "stdio", "command": " \t"},
        "sse": {"type": "sse", "url": "https://example.com/mcp"},
        "fragment": {"type": "streamable-http", "url": "https://example.com/mcp#"},
    }, {"duplicate": {"bearer_token_env_var": "TOKEN"}})
    result = load_plugin_mcp(tmp_path)
    assert set(result.servers) == {"valid"}
    assert set(result.errors) == {"duplicate", "invalid", "blank", "sse", "fragment"}


def test_package_paths_reject_symlink_escape_and_keep_opaque_arguments(tmp_path):
    package = tmp_path / "plugin"
    package.mkdir()
    (package / "escape").symlink_to(tmp_path, target_is_directory=True)
    write_mcp(package, {
        "escape": {"type": "stdio", "command": "./escape/server"},
        "valid": {"type": "stdio", "command": "python", "args": ["/runtime/input", "${PLUGIN_DATA}"], "cwd": "${PLUGIN_DATA}/cache"},
    })
    result = load_plugin_mcp(package)
    assert set(result.servers) == {"valid"}
    assert "escape" in result.errors
    assert expand_plugin_value("${PLUGIN_ROOT}:${PLUGIN_DATA}:${OTHER}", "/${PLUGIN_DATA}", "/data") == "/${PLUGIN_DATA}:/data:${OTHER}"


def test_null_config_and_invalid_auth_are_visible_failures(tmp_path):
    (tmp_path / "mcp.json").write_text("null")
    assert load_plugin_mcp(tmp_path).error
    write_mcp(tmp_path, {"http": {"type": "streamable-http", "url": "https://example.com/mcp"}}, {"http": {"bearer_token_env_var": "TOKEN\n"}})
    assert "http" in load_plugin_mcp(tmp_path).errors


def test_oversized_server_maps_have_one_bounded_summary(tmp_path):
    write_mcp(tmp_path, {f"server-{index}": {"type": "stdio", "command": "x"} for index in range(1000)},
              {f"unknown-{index}": {"bearer_token_env_var": "TOKEN"} for index in range(1000)})
    result = load_plugin_mcp(tmp_path)
    assert len(result.servers) == 6
    assert not result.errors
    assert "上限" in result.error and "不存在" in result.error
