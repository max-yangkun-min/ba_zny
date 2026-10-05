"""Safe failures for sandbox-only plugin capabilities."""

PLUGIN_MCP_UNSUPPORTED_RUNTIME = "plugin_mcp_unsupported_runtime"


class PluginMCPUnsupportedRuntimeError(ValueError):
    code = PLUGIN_MCP_UNSUPPORTED_RUNTIME
