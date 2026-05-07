from pathlib import Path

from blade_agent.host.tool_host._artifact_helpers import infer_content_type, is_binary_artifact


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
