from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from blade_agent.core.events import Event
from blade_agent.core.protocols.history import CheckpointGranularity
from blade_agent.core.runtime.types import LLMRequestConfig
from blade_agent.host.sessions.compaction import CompactionConfig, Compactor, MessageTokenCounter
from blade_agent.host.sessions.compaction.archive import Archiver
from blade_agent.host.sessions.compaction.summarizer import Summarizer


class FakeLLMClient:
    def __init__(self, responses: list[Any] | None = None) -> None:
        self.responses = list(responses or [])
        self.calls: list[dict[str, Any]] = []

    @property
    def default_model(self) -> str:
        return "fake-model"

    async def complete(
        self,
        messages: list[dict[str, Any]],
        *,
        tools: list[dict[str, Any]] | None = None,
        config: LLMRequestConfig | None = None,
        on_delta: Any = None,
        on_reasoning_delta: Any = None,
        on_tool_call_created: Any = None,
    ) -> dict[str, Any]:
        del tools, on_delta, on_reasoning_delta, on_tool_call_created
        self.calls.append({"messages": messages, "config": config})
        response = self.responses.pop(0) if self.responses else {"content": ""}
        if isinstance(response, BaseException):
            raise response
        if isinstance(response, dict):
            return response
        return {"content": str(response)}

    def prepare_history(
        self,
        messages: list[dict[str, Any]],
        *,
        config: LLMRequestConfig | None = None,
    ) -> list[dict[str, Any]]:
        del config
        return list(messages)


class InMemoryHistoryStore:
    def __init__(self) -> None:
        self._entries: list[dict[str, Any]] = []
        self._by_id: dict[str, dict[str, Any]] = {}
        self._active_branch: str | None = None
        self._next_id = 1

    def append(self, entry: dict[str, Any], *, branch_tip: str | None = None) -> str:
        raw = dict(entry)
        entry_id = str(raw.get("id") or self._next_id)
        self._next_id += 1
        raw["id"] = entry_id
        raw.setdefault("parent_id", branch_tip if branch_tip is not None else self._active_branch)
        self._entries.append(raw)
        self._by_id[entry_id] = raw
        self._active_branch = entry_id
        return entry_id

    def entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        chain: list[dict[str, Any]] = []
        current = branch_tip if branch_tip is not None else self._active_branch
        seen: set[str] = set()
        while current and current not in seen:
            seen.add(current)
            entry = self._by_id.get(current)
            if entry is None:
                break
            chain.append(_clone_entry(entry))
            parent_id = entry.get("parent_id")
            current = parent_id if isinstance(parent_id, str) else None
        chain.reverse()
        return chain

    def list_checkpoints(
        self,
        *,
        granularity: CheckpointGranularity = CheckpointGranularity.USER_MESSAGE,
        branch_tip: str | None = None,
    ) -> list[dict[str, Any]]:
        del granularity
        return self.entries(branch_tip=branch_tip)

    def checkout(self, checkpoint_id: str, position: str) -> dict[str, Any]:
        del position
        self._active_branch = checkpoint_id
        return {"branch_tip": checkpoint_id}

    def get_pending_tool_calls(
        self,
        *,
        branch_tip: str | None = None,
    ) -> list[tuple[str, dict[str, Any]]]:
        del branch_tip
        return []

    @property
    def branches(self) -> list[str]:
        return [self._active_branch] if self._active_branch else []

    @property
    def active_branch(self) -> str | None:
        return self._active_branch


class MessageContextBuilder:
    def __init__(self, history_store: InMemoryHistoryStore) -> None:
        self._history_store = history_store

    def build_llm_context(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        return [
            dict(entry["message"])
            for entry in self.build_llm_context_entries(branch_tip=branch_tip)
        ]

    def build_llm_context_entries(self, *, branch_tip: str | None = None) -> list[dict[str, Any]]:
        result: list[dict[str, Any]] = []
        for entry in self._history_store.entries(branch_tip=branch_tip):
            if entry.get("kind") not in {"message", "planning_summary", "compaction"}:
                continue
            message = entry.get("message")
            if isinstance(message, dict):
                result.append(dict(entry))
        return result


class CollectingEventHandler:
    def __init__(self) -> None:
        self.events: list[Event] = []

    def on_event(self, event: Event) -> None:
        self.events.append(event)


@dataclass
class LoadedConversation:
    name: str
    meta: dict[str, Any]
    entries: list[dict[str, Any]]


@pytest.fixture
def isolated_session_dir(tmp_path: Path) -> Path:
    session_dir = tmp_path / "session_01"
    session_dir.mkdir(parents=True, exist_ok=True)
    return session_dir


@pytest.fixture
def fake_compactor(isolated_session_dir: Path):
    def _make(
        *,
        history_entries: list[dict[str, Any]] | None = None,
        responses: list[Any] | None = None,
        archiver: Archiver | None = None,
        summarizer: Summarizer | None = None,
        config: CompactionConfig | None = None,
        event_handler: CollectingEventHandler | None = None,
        history_store: InMemoryHistoryStore | None = None,
        context_builder: MessageContextBuilder | None = None,
        token_counter: MessageTokenCounter | None = None,
    ) -> SimpleNamespace:
        store = history_store or InMemoryHistoryStore()
        for entry in history_entries or []:
            store.append(entry, branch_tip=entry.get("parent_id"))
        llm = FakeLLMClient(responses)
        builder = context_builder or MessageContextBuilder(store)
        real_archiver = archiver or Archiver(isolated_session_dir)
        real_summarizer = summarizer or Summarizer(
            llm,
            llm_config=LLMRequestConfig(model=llm.default_model, enable_thinking=False),
        )
        handler = event_handler or CollectingEventHandler()
        compactor = Compactor(
            history_store=store,
            context_builder=builder,
            archiver=real_archiver,
            summarizer=real_summarizer,
            config=config or CompactionConfig(ratio=0.75, context_window=80_000),
            event_handler=handler,
            token_counter=token_counter,
        )
        return SimpleNamespace(
            compactor=compactor,
            history_store=store,
            llm=llm,
            context_builder=builder,
            archiver=real_archiver,
            summarizer=real_summarizer,
            event_handler=handler,
            session_dir=isolated_session_dir,
        )

    return _make


def pytest_collection_modifyitems(config: pytest.Config, items: list[pytest.Item]) -> None:
    if config.option.markexpr == "compaction_online" or config.getoption(
        "run_e2e", default=False
    ):
        return
    skip_online = pytest.mark.skip(reason="需要显式使用 -m compaction_online 运行")
    for item in items:
        if "compaction_online" in item.keywords:
            item.add_marker(skip_online)


def load_fixture(name: str) -> LoadedConversation:
    path = Path(__file__).parent / "fixtures" / name
    payload = json.loads(path.read_text(encoding="utf-8"))
    return LoadedConversation(
        name=name,
        meta=payload.get("meta", {}),
        entries=payload.get("entries", []),
    )


def golden_summary(meta: dict[str, Any]) -> str:
    must_preserve = meta.get("must_preserve", [])
    preserved = "；".join(str(item) for item in must_preserve) or "(无)"
    return "\n".join(
        [
            "## 用户目标",
            "- 继续推进当前会话任务",
            "",
            "## 约束与偏好",
            "- 使用业务语言",
            "",
            "## 进展",
            "### 已完成",
            "- [x] 读取历史并完成压缩",
            "",
            "### 进行中",
            "- [ ] 等待下一轮继续执行",
            "",
            "### 受阻",
            "- (无)",
            "",
            "## 关键决策",
            "- **保留最近轮次**：避免丢失当前上下文",
            "",
            "## 下一步",
            "1. 继续执行当前任务",
            "",
            "## 关键上下文",
            f"- {preserved}",
        ]
    )


def _clone_entry(entry: dict[str, Any]) -> dict[str, Any]:
    return json.loads(json.dumps(entry, ensure_ascii=False))
