"""Tool input patches — fix model-specific quirks before tool execution."""

from .registry import apply_bash_patches, apply_path_patches

__all__ = ["apply_bash_patches", "apply_path_patches"]
