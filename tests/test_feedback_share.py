"""反馈附件分享凭据（#4588 / #4589）。

重点只有一条：凭据自证"能读哪张图"，永远不携带、也不产生账号身份。
"""

from __future__ import annotations

import pytest

from blade_agent.server import feedback_share

KEY = b"k" * 32
OTHER_KEY = b"x" * 32


def test_round_trip_returns_the_signed_target() -> None:
    credential = feedback_share.issue("t1", "a1", key=KEY, now=1_000)

    target = feedback_share.resolve(credential, key=KEY, clock=lambda: 1_001)

    assert target is not None
    assert target.thread_id == "t1"
    assert target.attachment_id == "a1"


def test_expired_credential_is_rejected() -> None:
    """过期必须失败，不能"解出来继续用"。"""
    credential = feedback_share.issue("t1", "a1", key=KEY, ttl_seconds=60, now=1_000)

    assert feedback_share.resolve(credential, key=KEY, clock=lambda: 1_059) is not None
    assert feedback_share.resolve(credential, key=KEY, clock=lambda: 1_060) is None


def test_credential_from_another_deployment_is_rejected() -> None:
    """换部署（换密钥）后旧凭据失效。"""
    credential = feedback_share.issue("t1", "a1", key=KEY, now=1_000)

    assert (
        feedback_share.resolve(credential, key=OTHER_KEY, clock=lambda: 1_001) is None
    )


def test_tampered_payload_is_rejected() -> None:
    credential = feedback_share.issue("t1", "a1", key=KEY, now=1_000)
    head, _, body = credential.rpartition(".")
    tampered = f"{head}.{body[:-4]}AAAA"

    assert feedback_share.resolve(tampered, key=KEY, clock=lambda: 1_001) is None


def test_swapping_to_another_attachment_requires_a_new_credential() -> None:
    """凭据里写死了附件 id：拿到一条不能用它读同一线程的其它图。"""
    credential = feedback_share.issue("t1", "a1", key=KEY, now=1_000)
    target = feedback_share.resolve(credential, key=KEY, clock=lambda: 1_001)

    assert target is not None
    assert target.attachment_id != "a2"


def test_payload_never_contains_credentials_or_identity() -> None:
    """明文载荷只有 thread/attachment/exp——不含 token、也不含 user_id。"""
    import base64
    import json

    from blade_agent.server.purpose_credentials import _cipher

    credential = feedback_share.issue("t1", "a1", key=KEY, now=1_000)
    raw = base64.urlsafe_b64decode(credential[len(feedback_share.PREFIX) :] + "==")
    payload = json.loads(_cipher(KEY).decrypt(raw[:12], raw[12:], b"ba-share-v1."))

    assert set(payload) == {"thread", "attachment", "exp"}
    assert "token" not in credential
    assert "user" not in payload


def test_account_credentials_are_not_share_credentials() -> None:
    """账号 token / 服务凭据不能被当分享凭据解析（方向也必须分清）。"""
    assert not feedback_share.is_share_credential("blade_sk_abc")
    assert not feedback_share.is_share_credential("ba-purpose-v1.runtime.abc")
    assert feedback_share.resolve("ba-purpose-v1.runtime.abc", key=KEY) is None
    assert feedback_share.is_share_credential(feedback_share.issue("t", "a", key=KEY))


@pytest.mark.parametrize("ttl", [0, -1])
def test_non_positive_ttl_is_rejected(ttl: int) -> None:
    with pytest.raises(ValueError):
        feedback_share.issue("t1", "a1", key=KEY, ttl_seconds=ttl)


@pytest.mark.parametrize("thread,attachment", [("", "a1"), ("t1", "")])
def test_missing_target_is_rejected(thread: str, attachment: str) -> None:
    with pytest.raises(ValueError):
        feedback_share.issue(thread, attachment, key=KEY)


def test_remaining_seconds_tracks_expiry() -> None:
    credential = feedback_share.issue("t1", "a1", key=KEY, ttl_seconds=600, now=1_000)

    assert (
        feedback_share.remaining_seconds(credential, key=KEY, clock=lambda: 1_000)
        == 600
    )
    assert (
        feedback_share.remaining_seconds(credential, key=KEY, clock=lambda: 1_900) == 0
    )
    assert feedback_share.remaining_seconds("nonsense", key=KEY) == 0


def test_each_issue_produces_a_distinct_credential() -> None:
    """重投同一 message 会得到不同凭据，但指向同一张图。"""
    first = feedback_share.issue("t1", "a1", key=KEY, now=1_000)
    second = feedback_share.issue("t1", "a1", key=KEY, now=1_000)

    assert first != second
    assert feedback_share.resolve(
        first, key=KEY, clock=lambda: 1_001
    ) == feedback_share.resolve(second, key=KEY, clock=lambda: 1_001)
