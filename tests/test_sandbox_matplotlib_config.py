from __future__ import annotations

from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SANDBOX_DIR = ROOT / "docker" / "sandbox-images" / "default"


def test_sandbox_matplotlibrc_defaults_to_cjk_fonts() -> None:
    config = (SANDBOX_DIR / "matplotlibrc").read_text(encoding="utf-8")

    assert "font.family: sans-serif" in config
    assert "Noto Sans CJK JP" in config
    assert "WenQuanYi Micro Hei" in config
    assert "DejaVu Sans" in config
    assert "axes.unicode_minus: False" in config


def test_sandbox_dockerfile_installs_global_matplotlibrc() -> None:
    dockerfile = (SANDBOX_DIR / "Dockerfile").read_text(encoding="utf-8")

    assert "COPY docker/sandbox-images/default/matplotlibrc /etc/matplotlib/matplotlibrc" in dockerfile
    assert "MPLCONFIGDIR=/etc/matplotlib" in dockerfile
