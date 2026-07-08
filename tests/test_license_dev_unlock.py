"""dev_license_unlock —— 开发构建专用 license 门旁路（spec 260707-license-fail-close §5A）。

三道互锁：模块存在（镜像构建剔除）× BLADE_ENV != production × 密串哈希匹配。
测试全部走真实门（real_license），逐条验证互锁缺一不可。
"""

import hashlib
import sys

import pytest

from blade_agent.services import dev_license_unlock, license_client
from blade_agent.services.license_client import LicenseCheckFailed, LicenseClient

pytestmark = [pytest.mark.real_license, pytest.mark.asyncio]

# 测试自备密串：把模块内置哈希换成已知明文的哈希，不依赖仓库真实明文。
_TEST_PLAIN = "bdlu-test-passphrase"
_TEST_HASH = hashlib.sha256(_TEST_PLAIN.encode()).hexdigest()


@pytest.fixture(autouse=True)
def _reset_unlock_cache(monkeypatch: pytest.MonkeyPatch):
    """每条用例独立判定：清结果缓存 + 换成测试哈希 + 清相关 env。"""
    monkeypatch.setattr(dev_license_unlock, "_cached", None)
    monkeypatch.setattr(dev_license_unlock, "_PASSPHRASE_SHA256", _TEST_HASH)
    monkeypatch.delenv("BLADE_DEV_LICENSE_UNLOCK", raising=False)
    monkeypatch.delenv("BLADE_ENV", raising=False)
    yield
    dev_license_unlock._cached = None


def _bare_client() -> LicenseClient:
    # 未配置 license（无 bo）：fail-close 下 require_valid_license 应拒
    return LicenseClient(base_url="")


async def test_unlock_bypasses_gate(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", _TEST_PLAIN)
    await _bare_client().require_valid_license("tok")  # 不抛 = 放行


async def test_wrong_passphrase_stays_fail_close(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", "bdlu-wrong")
    with pytest.raises(LicenseCheckFailed):
        await _bare_client().require_valid_license("tok")


async def test_no_passphrase_stays_fail_close() -> None:
    with pytest.raises(LicenseCheckFailed):
        await _bare_client().require_valid_license("tok")


async def test_production_blocks_unlock(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_ENV", "production")
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", _TEST_PLAIN)
    with pytest.raises(LicenseCheckFailed):
        await _bare_client().require_valid_license("tok")


async def test_module_absent_stays_fail_close(monkeypatch: pytest.MonkeyPatch) -> None:
    """模拟镜像环境：模块不可导入 → ImportError → 恒 fail-close。"""
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", _TEST_PLAIN)
    # sys.modules 值为 None → from-import 抛 ImportError（模拟镜像里模块被剔除）
    monkeypatch.setitem(sys.modules, "blade_agent.services.dev_license_unlock", None)
    with pytest.raises(LicenseCheckFailed):
        await _bare_client().require_valid_license("tok")


def test_result_is_cached(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", _TEST_PLAIN)
    assert dev_license_unlock.is_dev_unlocked() is True
    # 缓存后改 env 不再影响判定（进程生命周期内一次定型）
    monkeypatch.setenv("BLADE_DEV_LICENSE_UNLOCK", "changed")
    assert dev_license_unlock.is_dev_unlocked() is True


def test_gate_helper_false_on_import_error(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setitem(sys.modules, "blade_agent.services.dev_license_unlock", None)
    assert license_client._dev_unlocked() is False
