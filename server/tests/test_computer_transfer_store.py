"""大文件中转的分块与续传语义。"""

from __future__ import annotations

import hashlib
from datetime import timedelta
from pathlib import Path

import pytest

from blade_agent.server.computer_transfer_store import (
    MAX_TRANSFER_BYTES,
    TRANSFER_IDLE_TIMEOUT,
    ComputerTransferStore,
    TransferError,
    _now,
)


@pytest.fixture()
def store(tmp_path: Path) -> ComputerTransferStore:
    return ComputerTransferStore(tmp_path / "transfers")


def _create(store: ComputerTransferStore, size: int = 10, **kwargs):  # noqa: ANN202
    params = {
        "session_id": "s1",
        "daemon_id": "dmi_1",
        "user_id": "u1",
        "direction": "push",
        "remote_path": "/Users/kim/a.bin",
        "total_size": size,
    }
    params.update(kwargs)
    return store.create(**params)


def test_chunks_append_in_order(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=6)
    store.append_chunk(transfer, 0, b"abc")
    assert transfer.received == 3
    store.append_chunk(transfer, 3, b"def")
    assert transfer.received == 6
    assert transfer.temp_path.read_bytes() == b"abcdef"


def test_out_of_order_chunk_is_rejected(store: ComputerTransferStore) -> None:
    """续传的语义就是"从已提交处继续"，乱序块没有正确的处理方式。"""
    transfer = _create(store, size=6)
    store.append_chunk(transfer, 0, b"abc")
    with pytest.raises(TransferError, match="对不上"):
        store.append_chunk(transfer, 5, b"x")


def test_resume_continues_from_the_committed_offset(store: ComputerTransferStore) -> None:
    """断线重来时客户端先读 received，从那里接着传——这就是续传点。"""
    transfer = _create(store, size=9)
    store.append_chunk(transfer, 0, b"abc")
    # 假装这里断了，客户端重连后读到 received=3
    assert transfer.received == 3
    store.append_chunk(transfer, transfer.received, b"def")
    store.append_chunk(transfer, transfer.received, b"ghi")
    assert transfer.temp_path.read_bytes() == b"abcdefghi"


def test_replaying_an_already_committed_chunk_is_rejected(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=6)
    store.append_chunk(transfer, 0, b"abc")
    with pytest.raises(TransferError):
        store.append_chunk(transfer, 0, b"abc")


def test_writing_past_the_declared_size_is_rejected(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=3)
    with pytest.raises(TransferError, match="超过"):
        store.append_chunk(transfer, 0, b"abcd")


def test_finished_transfer_takes_no_more_chunks(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=3)
    store.append_chunk(transfer, 0, b"abc")
    store.mark(transfer, "done")
    with pytest.raises(TransferError, match="已结束"):
        store.append_chunk(transfer, 3, b"x")


def test_size_over_the_cap_is_rejected(store: ComputerTransferStore) -> None:
    with pytest.raises(TransferError, match="GB"):
        _create(store, size=MAX_TRANSFER_BYTES + 1)


def test_checksum_verifies_relayed_content(store: ComputerTransferStore) -> None:
    payload = b"hello world"
    digest = hashlib.sha256(payload).hexdigest()
    transfer = _create(store, size=len(payload), sha256=digest)
    store.append_chunk(transfer, 0, payload)
    assert store.verify_checksum(transfer) is True


def test_checksum_catches_corruption(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=5, sha256=hashlib.sha256(b"hello").hexdigest())
    store.append_chunk(transfer, 0, b"world")
    assert store.verify_checksum(transfer) is False


def test_no_checksum_means_no_verification(store: ComputerTransferStore) -> None:
    transfer = _create(store, size=5)
    store.append_chunk(transfer, 0, b"hello")
    assert store.verify_checksum(transfer) is True


def test_token_must_match_its_own_transfer(store: ComputerTransferStore) -> None:
    """票据是这条 HTTP 通道的全部凭据，光有 id 或光有票据都不该放行。"""
    a = _create(store)
    b = _create(store)
    assert store.get_by_token(a.id, a.token) is a
    assert store.get_by_token(a.id, b.token) is None
    assert store.get_by_token(b.id, a.token) is None
    assert store.get_by_token(a.id, "nope") is None


def test_delete_removes_the_temp_file_and_the_token(store: ComputerTransferStore) -> None:
    transfer = _create(store)
    path = transfer.temp_path
    assert path.exists()
    assert store.delete(transfer.id) is True
    assert not path.exists()
    assert store.get_by_token(transfer.id, transfer.token) is None
    assert store.delete(transfer.id) is False


def test_sweep_reclaims_idle_transfers(store: ComputerTransferStore) -> None:
    """2 GB 的临时文件留在盘上没人管是会出事的。"""
    fresh = _create(store)
    stale = _create(store)
    stale.updated_at = _now() - TRANSFER_IDLE_TIMEOUT - timedelta(minutes=1)
    stale_path = stale.temp_path

    assert store.sweep() == 1
    assert not stale_path.exists()
    assert store.get(fresh.id) is not None


def test_rejects_an_unknown_direction(store: ComputerTransferStore) -> None:
    with pytest.raises(TransferError, match="方向"):
        _create(store, direction="sideways")


def test_sweep_reclaims_orphan_files_without_records(store: ComputerTransferStore) -> None:
    """服务端重启后内存记录全没了，上一轮的临时文件再也没人认领。"""
    import os
    import time

    orphan = store._root / "tr_orphan-abc"  # noqa: SLF001
    orphan.write_bytes(b"x" * 10)
    old = time.time() - TRANSFER_IDLE_TIMEOUT.total_seconds() - 60
    os.utime(orphan, (old, old))

    assert store.sweep() >= 1
    assert not orphan.exists()


def test_startup_sweep_clears_everything_left_behind(store: ComputerTransferStore) -> None:
    leftover = store._root / "tr_leftover"  # noqa: SLF001
    leftover.write_bytes(b"x")
    assert store.sweep_orphans_on_start() == 1
    assert not leftover.exists()


def test_sweep_keeps_files_that_still_have_records(store: ComputerTransferStore) -> None:
    transfer = _create(store)
    assert store.sweep() == 0
    assert transfer.temp_path.exists()
