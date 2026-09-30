from __future__ import annotations

import base64
from pathlib import Path

from blade_agent.host.orchestrator.chat_history import (
    _IMAGE_ATTACHMENT_MAX_BYTES,
    ImageAttachmentPolicy,
)
from blade_agent.host.orchestrator.chat_history import _inject_image_attachments


def test_inject_image_attachments_appends_runtime_image_parts(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-1"
    session_dir.mkdir()
    image_path = session_dir / "img.png"
    image_path.write_bytes(b"png-bytes")

    result = _inject_image_attachments(
        "[附件: img.png] 已上传到工作区路径: img.png",
        session_dir,
    )

    assert isinstance(result, list)
    assert result[0] == {
        "type": "text",
        "text": "[附件: img.png] 已上传到工作区路径: img.png",
    }
    assert result[1] == {
        "type": "image_url",
        "image_url": {
            "url": f"data:image/png;base64,{base64.b64encode(b'png-bytes').decode('ascii')}",
        },
    }


def test_inject_image_attachments_rejects_sandbox_escape(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-3"
    session_dir.mkdir()
    outside = tmp_path / "secret.png"
    outside.write_bytes(b"secret-bytes")

    for bad_path in ("/etc/passwd.png", "../secret.png", str(outside)):
        result = _inject_image_attachments(
            f"[附件: x.png] 已上传到工作区路径: {bad_path}",
            session_dir,
        )
        assert result == f"[附件: x.png] 已上传到工作区路径: {bad_path}", bad_path


def test_inject_image_attachments_skips_oversized_files(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-5"
    session_dir.mkdir()
    huge = session_dir / "huge.png"
    huge.write_bytes(b"\x00" * (_IMAGE_ATTACHMENT_MAX_BYTES + 1))

    result = _inject_image_attachments(
        "[附件: huge.png] 已上传到工作区路径: huge.png",
        session_dir,
    )
    assert isinstance(result, str)
    assert "[图片未发送给模型: huge.png]" in result
    assert "图片文件超过大小限制" in result


def test_inject_image_attachments_handles_paths_with_spaces(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-4"
    session_dir.mkdir()
    (session_dir / "cover image.png").write_bytes(b"cover-bytes")

    result = _inject_image_attachments(
        "[附件: cover image.png] 已上传到工作区路径: cover image.png",
        session_dir,
    )
    assert isinstance(result, list)
    assert any(p.get("type") == "image_url" for p in result)


def test_inject_image_attachments_falls_back_to_name_without_path(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-2"
    session_dir.mkdir()
    (session_dir / "img.jpeg").write_bytes(b"jpeg-bytes")

    result = _inject_image_attachments("你看到了什么？\n\n[附件: img.jpeg]", session_dir)

    assert isinstance(result, list)
    assert result[-1] == {
        "type": "image_url",
        "image_url": {
            "url": f"data:image/jpeg;base64,{base64.b64encode(b'jpeg-bytes').decode('ascii')}",
        },
    }


def test_inject_image_attachments_does_not_read_files_when_message_has_image_part(
    tmp_path: Path,
) -> None:
    session_dir = tmp_path / "session-direct"
    session_dir.mkdir()
    (session_dir / "img.png").write_bytes(b"file-bytes")
    direct_image = {
        "type": "image_url",
        "image_url": {"url": "data:image/png;base64,direct"},
    }

    result = _inject_image_attachments(
        [
            {
                "type": "text",
                "text": "[附件: img.png] 已上传到工作区路径: img.png",
            },
            direct_image,
        ],
        session_dir,
    )

    assert result == [
        {
            "type": "text",
            "text": "[附件: img.png] 已上传到工作区路径: img.png",
        },
        direct_image,
    ]


def test_inject_image_attachments_replaces_direct_image_parts_for_text_model(
    tmp_path: Path,
) -> None:
    session_dir = tmp_path / "session-direct-text"
    session_dir.mkdir()
    direct_image = {
        "type": "image_url",
        "image_url": {"url": "data:image/png;base64,direct"},
    }

    result = _inject_image_attachments(
        [
            {
                "type": "text",
                "text": "[附件: img.png] 已上传到工作区路径: img.png",
            },
            direct_image,
        ],
        session_dir,
        ImageAttachmentPolicy(supports_image_input=False),
    )

    assert isinstance(result, list)
    assert result == [
        {
            "type": "text",
            "text": "[附件: img.png] 已上传到工作区路径: img.png",
        },
        {
            "type": "text",
            "text": (
                "[图片未发送给模型: img.png]\n"
                "原因: 当前模型不支持图片输入。图片已保存到工作区路径: img.png"
            ),
        },
    ]


def test_inject_image_attachments_omits_images_for_text_model(tmp_path: Path) -> None:
    session_dir = tmp_path / "session-6"
    session_dir.mkdir()
    (session_dir / "img.png").write_bytes(b"png-bytes")

    result = _inject_image_attachments(
        "[附件: img.png] 已上传到工作区路径: img.png",
        session_dir,
        ImageAttachmentPolicy(supports_image_input=False),
    )

    assert isinstance(result, str)
    assert "image_url" not in result
    assert "[图片未发送给模型: img.png]" in result
    assert "当前模型不支持图片输入" in result
