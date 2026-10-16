"""Check the connector package contract before runtime validation; stdlib only."""
import json
import sys
import re
from pathlib import Path
from urllib.parse import urlsplit

root = Path(sys.argv[1]).resolve()
errors = []

def require(ok, message):
    if not ok:
        errors.append(message)

def read(name):
    p = (root / name).resolve()
    if not p.is_relative_to(root):
        raise ValueError('Package path escapes root')
    return json.loads(p.read_text())

try:
    plugin = read('plugin.json')
    mcp = read('mcp.json')
    require(plugin.get('$schema') == 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', 'plugin.json: missing/wrong $schema')
    require(mcp.get('$schema') == 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json', 'mcp.json: missing/wrong $schema')
    name = plugin.get('name', '')
    require(isinstance(name, str) and len(name) <= 64 and bool(re.fullmatch(r'[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?', name)) and '--' not in name and '..' not in name, 'plugin name: invalid BA directory name')
    extension = plugin['extensions']['cn.com.bladeai.agent']
    config = extension.get('config')
    if config is not None:
        schema = read(config['schema'])
        require(schema.get('$schema') == 'https://json-schema.org/draft/2020-12/schema', 'config schema: use draft 2020-12')
        props, fields = schema['properties'], config['fields']
        require(schema.get('type') == 'object', 'config schema: type must be object')
        require(set(props) == set(fields), 'config fields must match schema properties')
        for name, field in fields.items():
            title = str(props.get(name, {}).get('title', ''))
            raw_session = 'cookie' in name.lower() or 'cookie' in title.lower()
            require(not raw_session, f'{name}: do not ask users to enter Cookie; implement login and keep session state private')
            require(field.get('scope') == 'personal', f'{name}: connectors require personal scope')
            require(isinstance(field.get('secret'), bool), f'{name}: explicit secret boolean required')
            if field.get('scope') == 'personal':
                require(not field.get('env'), f'{name}: personal config uses per-call metadata, not env')
            if field.get('secret'):
                require(props.get(name, {}).get('writeOnly') is True, f'{name}: secret field should be writeOnly')
    # Only the two supported forms: no bundled OpenCLI or Node runtime.
    for path in root.rglob('*'):
        lowered = path.name.lower()
        require(lowered != 'node_modules' and 'opencli' not in lowered, f'{path.relative_to(root)}: do not bundle OpenCLI or Node runtime; use MCP + API or MCP + browser')
    connector = extension['connector']
    authorization = connector.get('authorization')
    if authorization is not None:
        require(authorization.get('type') == 'browser', 'authorization: type must be browser')
        url = urlsplit(authorization.get('url', ''))
        require(url.scheme in ('http', 'https') and bool(url.hostname) and url.username is None and url.password is None, 'authorization: use a real HTTP(S) login URL without credentials')
    operations = connector.get('operations')
    require(isinstance(operations, list), 'connector.operations: explicit array required, use [] for login-only packages')
    refs = [connector['lifecycle']['connect'], connector['lifecycle']['verify']] + (operations if isinstance(operations, list) else [])
    if 'disconnect' in connector['lifecycle']:
        refs.append(connector['lifecycle']['disconnect'])
    seen = set()
    for ref in refs:
        require(ref.get('server') in mcp['mcpServers'], 'operation refers to undefined MCP server')
        require(isinstance(ref.get('tool'), str) and bool(ref['tool']), 'operation missing tool name')
        server = mcp['mcpServers'].get(ref.get('server'), {})
        require(server.get('type') == 'stdio', 'connector tool must reference a stdio server')
        key = (ref.get('server'), ref.get('tool'))
        require(key not in seen, 'connector tool reference is duplicated')
        seen.add(key)
except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
    errors.append('Invalid package structure: ' + type(exc).__name__)

for error in errors:
    print('FAIL:', error)
if errors:
    sys.exit(1)
print('PASS: Connector manifest/config checks. Still run MCP connect AND verify, assert status=connected, and test business operations.')
