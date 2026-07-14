from __future__ import annotations

from blade_agent.host.sandbox._docker_async_exec import (
    DockerExecOutput,
    decode_multiplexed_frames,
)


def _frame(stream: int, data: bytes) -> bytes:
    return bytes([stream, 0, 0, 0]) + len(data).to_bytes(4, "big") + data


def test_decode_multiplexed_frames_keeps_partial_tail() -> None:
    first = _frame(1, b"hello")
    second = _frame(2, b"error")
    buffer = bytearray(first + second[:10])

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"hello")
    ]
    assert buffer == bytearray(second[:10])

    buffer.extend(second[10:])
    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stderr", data=b"error")
    ]
    assert buffer == bytearray()


def test_decode_multiplexed_frames_handles_empty_and_unknown_stream() -> None:
    buffer = bytearray(_frame(1, b"") + _frame(9, b"data"))

    assert decode_multiplexed_frames(buffer) == [
        DockerExecOutput(stream="stdout", data=b"data")
    ]
    assert buffer == bytearray()
