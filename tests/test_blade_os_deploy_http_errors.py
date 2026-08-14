"""blade_os_deploy.py / market_publish.py 的 ``_http_error()`` 三态映射。

网络抖动/blade-os 自身问题不该跟"真的没有部署记录"用同一个 404——那会诱导
agent 把连不上误判成部署失败去重新 up（见 deploy SKILL.md）。这里两个路由
模块各自的 ``_http_error`` 都要覆盖到，它们是各自独立的一份实现，不是共用的。
"""

from __future__ import annotations

import pytest

from blade_agent.server.routes import blade_os_deploy, market_publish
from blade_agent.services.app_publish import (
    BladeOsDeployNotFoundError,
    BladeOsUnreachableError,
    BladeOsUpstreamError,
    PublishError,
    PublishProjectRequiredError,
)


@pytest.mark.parametrize("module", [blade_os_deploy, market_publish])
def test_http_error_maps_typed_exceptions(module) -> None:
    assert module._http_error(BladeOsUnreachableError("连不上")).status_code == 503
    assert module._http_error(BladeOsUpstreamError("blade-os 5xx")).status_code == 502
    assert module._http_error(PublishProjectRequiredError("没有项目")).status_code == 422
    assert module._http_error(BladeOsDeployNotFoundError("没有部署")).status_code == 404


@pytest.mark.parametrize("module", [blade_os_deploy, market_publish])
def test_http_error_keeps_legacy_string_matching_for_plain_publish_error(module) -> None:
    """普通 PublishError(不是上面几个新子类)行为不变——"无权"→403，其余默认 400，
    命中"不存在"/"尚未部署"等关键字才升级成 404。"""
    assert module._http_error(PublishError("无权发布该会话")).status_code == 403
    assert module._http_error(PublishError("会话不存在")).status_code == 404
    assert module._http_error(PublishError("参数错误")).status_code == 400
