"""Ship-attack session template.

ship-attack v2 引入的独立 template_id。用户从 ship-attack 页面点"新建 session"
创建的会话会使用这个模板；Engine 的 "首次触发 skill 自动绑定"（见
`engine._maybe_bind_first_skill`）仅对此模板生效，避免污染其他模板下的会话。
"""

from __future__ import annotations

from ..modes import ModeId
from ._types import SessionTemplate, TemplateId

SHIP_ATTACK_TEMPLATE = SessionTemplate(
    id=TemplateId.SHIP_ATTACK,
    title="作战推演",
    default_mode=ModeId.EXECUTING,
)
