import io
from pathlib import Path

from PIL import Image

from blade_agent.host.tool_host._artifact_helpers import (
    _IMAGE_MAX_DIMENSION,
    infer_content_type,
    is_binary_artifact,
    resize_image,
)


def _png_bytes(width: int, height: int) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (width, height), (10, 20, 30)).save(buf, format="PNG")
    return buf.getvalue()


def test_infer_content_type_falls_back_for_presentation_extensions() -> None:
    assert infer_content_type(Path("slides.pptx")) == (
        "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    )
    assert infer_content_type(Path("slides.ppt")) == "application/vnd.ms-powerpoint"
    assert infer_content_type(Path("slides.pptm")) == (
        "application/vnd.ms-powerpoint.presentation.macroenabled.12"
    )


def test_is_binary_artifact_treats_presentations_as_binary() -> None:
    assert is_binary_artifact(
        Path("slides.pptx"),
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    )
    assert is_binary_artifact(Path("slides.ppt"), "application/vnd.ms-powerpoint")
    assert is_binary_artifact(
        Path("slides.pptm"),
        "application/vnd.ms-powerpoint.presentation.macroEnabled.12",
    )


def test_resize_image_leaves_within_budget_untouched() -> None:
    # 扩展侧已把截图压到 ≤1280（displayed 尺寸），host 不得二次缩放，
    # 否则模型看到的尺寸与 displayed 不符、CLI 坐标换算失真（需求 2）。
    raw = _png_bytes(1280, 800)
    resized_bytes, _mime, original_size, resized_size = resize_image(raw, "shot.png")
    assert resized_bytes is raw
    assert original_size == (1280, 800)
    assert resized_size == (1280, 800)


def test_resize_image_square_at_budget_untouched() -> None:
    raw = _png_bytes(_IMAGE_MAX_DIMENSION, _IMAGE_MAX_DIMENSION)
    resized_bytes, _mime, original_size, resized_size = resize_image(raw, "shot.png")
    assert resized_bytes is raw
    assert resized_size == (_IMAGE_MAX_DIMENSION, _IMAGE_MAX_DIMENSION)


def test_resize_image_scales_when_over_budget() -> None:
    raw = _png_bytes(2560, 1600)
    _resized_bytes, _mime, original_size, resized_size = resize_image(raw, "shot.png")
    assert original_size == (2560, 1600)
    # 最长边压到 1280，等比缩放。
    assert max(resized_size) == _IMAGE_MAX_DIMENSION
    assert resized_size == (1280, 800)
