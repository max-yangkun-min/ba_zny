"""Tool host implementations and registry."""

from .bash import BashToolProvider
from .builtin import BuiltinToolProvider
from .file_ops import FileToolProvider
from .fork import ForkRequest, ForkToolProvider
from .headless import (
    SUBMIT_RESULT_LLM_NAME,
    SUBMIT_RESULT_LOCAL_NAME,
    SUBMIT_RESULT_RUNTIME_NAME,
    SubmitResultToolProvider,
    build_submit_result_spec,
)
from .langchain import LangChainToolAdapter
from .mcp import (
    McpToolProvider,
    SkillMcpBinding,
    connect_mcp_tool_provider,
    ensure_mcp_providers_for_session_skills,
)
from .registry import (DynamicToolEntry, MutableLoopToolRegistry,
                       SupportsDynamicToolLoading, ToolConflictError,
                       ToolRegistry)
from .search import SearchToolProvider
from .skill import SkillToolProvider
from .webfetch import JinaWebFetchProvider

__all__ = [
    "BashToolProvider",
    "BuiltinToolProvider",
    "FileToolProvider",
    "ForkRequest",
    "ForkToolProvider",
    "SUBMIT_RESULT_LLM_NAME",
    "SUBMIT_RESULT_LOCAL_NAME",
    "SUBMIT_RESULT_RUNTIME_NAME",
    "SubmitResultToolProvider",
    "build_submit_result_spec",
    "JinaWebFetchProvider",
    "LangChainToolAdapter",
    "DynamicToolEntry",
    "MutableLoopToolRegistry",
    "SupportsDynamicToolLoading",
    "McpToolProvider",
    "SkillMcpBinding",
    "connect_mcp_tool_provider",
    "SearchToolProvider",
    "SkillToolProvider",
    "ensure_mcp_providers_for_session_skills",
    "ToolConflictError",
    "ToolRegistry",
]
