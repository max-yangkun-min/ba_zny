"""/api/deploy-to-os 请求体里 ComposeParams（Pydantic 层）的校验。"""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from blade_agent.server.routes.blade_os_deploy import ComposeParams


def test_compose_params_accepts_real_ints() -> None:
    params = ComposeParams(container_port=8080, host_port=42000)
    assert params.container_port == 8080
    assert params.host_port == 42000


def test_compose_params_rejects_boolean_ports() -> None:
    """Codex review 指出（P2，已核实为真实 bug）：Python 里 bool 是 int 的子类，
    Pydantic 非严格模式的 int 字段会把 True/False 悄悄转成 1/0，
    DeployComposeParams.__post_init__ 里的 isinstance(port, bool) 校验因此
    永远看不到 bool 值——直接打 REST 接口的畸形请求（比如 container_port: true）
    会用端口 1 生成一次部署，而不是被拒绝。改成 StrictInt 后 Pydantic 自己
    在这一层就该拒绝。"""
    with pytest.raises(ValidationError):
        ComposeParams(container_port=True, host_port=42000)
    with pytest.raises(ValidationError):
        ComposeParams(container_port=8080, host_port=False)
