"""Host-layer implementations for Blade Agent."""

from .engine import Engine
from .execution import LocalExecutionRuntime, SessionExecutionRuntime
from .llm import EngineConfig, LLMProfile, OpenAICompatLLMClient
from .memory import MemoryStore
from .orchestrator import (
    ChatOrchestrator,
    ChatRequest,
    ChatResult,
    PromptBuildResult,
    PromptBuilder,
)
from .projections import ContentBlock, PatchEnvelope, ProjectionBuilder, ToolCallProjection, TurnProjection
from .sessions import (
    ContextBuilder,
    JsonlHistoryStore,
    MODES,
    TEMPLATES,
    ModeId,
    ModeManager,
    ModeSpec,
    SessionConfig,
    SessionIndex,
    SessionManager,
    TemplateId,
)
from .skills import SkillMeta, SkillRegistry

__all__ = [
    "ChatOrchestrator",
    "ChatRequest",
    "ChatResult",
    "ContextBuilder",
    "ContentBlock",
    "Engine",
    "EngineConfig",
    "JsonlHistoryStore",
    "LLMProfile",
    "LocalExecutionRuntime",
    "MODES",
    "ModeId",
    "MemoryStore",
    "ModeManager",
    "ModeSpec",
    "OpenAICompatLLMClient",
    "PatchEnvelope",
    "ProjectionBuilder",
    "PromptBuildResult",
    "PromptBuilder",
    "SessionExecutionRuntime",
    "SessionConfig",
    "SessionIndex",
    "SessionManager",
    "SkillMeta",
    "SkillRegistry",
    "TEMPLATES",
    "TemplateId",
    "ToolCallProjection",
    "TurnProjection",
]
