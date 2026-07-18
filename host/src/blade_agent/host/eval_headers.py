"""评测可观测性：把 blade_agent 的 LLM 调用透出到 llm-gateway。

llm-gateway 通过以下 header 识别一次评测调用的归属（详见网关观测设计 §4 §6）：

会话与 agent 维度：
- x-eval-session-id        必须；用户视角的会话 id（直接用 blade_agent 的 session_id）
- x-eval-agent-id          session 内唯一；默认 "main"，fork 子 agent 用 "fork-N"
- x-eval-parent-agent-id   fork 子 agent 必填，指向父 agent_id
- x-eval-agent-name        agent 类型，固定 "blade_agent"（区分自家 / 第三方）
- x-eval-agent-kind        main | fork | managed

调用维度：
- x-eval-call-role         在该 agent 内本次调用的角色：
                           main / compaction / meta:title / meta:plan / meta:memory

设计要点：
- session × agent 二维结构：每个 blade_agent session 是一个 session，
  内部主对话 = agent_id "main"，每次 fork 派生新 agent 树节点。
- 压缩 / 元调用归属父 agent，**不**作为独立 agent；它们用 call_role 区分。
- 对非 gateway 上游（OpenRouter / 直连 OpenAI 等）无害——它们忽略未知 header。
"""

from __future__ import annotations

from blade_agent.core.tracing import SESSION_ID_HEADER

AGENT_NAME = "blade_agent"
ROOT_AGENT_ID = "main"


def build_eval_headers(
    session_id: str | None,
    *,
    agent_id: str = ROOT_AGENT_ID,
    parent_agent_id: str | None = None,
    agent_kind: str = "main",
    agent_name: str = AGENT_NAME,
    call_role: str = "main",
    user_id: str | None = None,
) -> dict[str, str]:
    """构造评测 header；session_id 为空时返回空 dict（不拦截非评测路径）。"""
    if not session_id:
        # 即使非评测路径，有 user_id 也要传（用于 llm-gateway 用量统计）
        if user_id:
            return {"x-user-id": user_id}
        return {}
    h: dict[str, str] = {
        SESSION_ID_HEADER: session_id,
        "x-eval-session-id": session_id,
        "x-eval-agent-id": agent_id or ROOT_AGENT_ID,
        "x-eval-agent-name": agent_name,
        "x-eval-agent-kind": agent_kind or "main",
        "x-eval-call-role": call_role or "main",
    }
    if parent_agent_id:
        h["x-eval-parent-agent-id"] = parent_agent_id
    if user_id:
        h["x-user-id"] = user_id
    return h


def agent_id_from_loop_name(loop_name: str | None) -> str:
    """blade_agent 的 loop_name → 评测的 agent_id 命名约定。

    主 chat loop 的 loop_name 通常是 "root"，对应评测语义里的 "main"；
    fork 子 loop 的 loop_name 形如 "agent:abc12345"，直接作为 agent_id 使用。
    """
    if not loop_name or loop_name == "root":
        return ROOT_AGENT_ID
    return loop_name


def merge_eval_headers(
    existing: dict[str, str] | None,
    session_id: str | None,
    *,
    agent_id: str = ROOT_AGENT_ID,
    parent_agent_id: str | None = None,
    agent_kind: str = "main",
    agent_name: str = AGENT_NAME,
    call_role: str = "main",
    user_id: str | None = None,
) -> dict[str, str] | None:
    """与现有 extra_headers（如 trace_context）合并。"""
    new = build_eval_headers(
        session_id,
        agent_id=agent_id,
        parent_agent_id=parent_agent_id,
        agent_kind=agent_kind,
        agent_name=agent_name,
        call_role=call_role,
        user_id=user_id,
    )
    if not new:
        return existing
    merged = dict(existing or {})
    merged.update(new)
    return merged
