"""Terminal color theme -- lightweight ANSI styling, zero dependencies."""

from __future__ import annotations


# ── ANSI escape helpers ──────────────────────────────────────────────

def _fg(code: int) -> str:
    return f"\033[{code}m"


_RESET = "\033[0m"
_BOLD = "\033[1m"
_DIM = "\033[2m"
_ITALIC = "\033[3m"


# ── Semantic color palette ───────────────────────────────────────────

CYAN = _fg(36)
GREEN = _fg(32)
YELLOW = _fg(33)
RED = _fg(31)
BLUE = _fg(34)
MAGENTA = _fg(35)
WHITE = _fg(37)
DIM = _DIM
BOLD = _BOLD
ITALIC = _ITALIC
RESET = _RESET


# ── Convenience formatters ───────────────────────────────────────────

def cyan(text: str) -> str:
    return f"{CYAN}{text}{RESET}"


def green(text: str) -> str:
    return f"{GREEN}{text}{RESET}"


def yellow(text: str) -> str:
    return f"{YELLOW}{text}{RESET}"


def red(text: str) -> str:
    return f"{RED}{text}{RESET}"


def blue(text: str) -> str:
    return f"{BLUE}{text}{RESET}"


def magenta(text: str) -> str:
    return f"{MAGENTA}{text}{RESET}"


def dim(text: str) -> str:
    return f"{DIM}{text}{RESET}"


def bold(text: str) -> str:
    return f"{BOLD}{text}{RESET}"


def bold_cyan(text: str) -> str:
    return f"{BOLD}{CYAN}{text}{RESET}"


def bold_green(text: str) -> str:
    return f"{BOLD}{GREEN}{text}{RESET}"


def bold_yellow(text: str) -> str:
    return f"{BOLD}{YELLOW}{text}{RESET}"


def bold_red(text: str) -> str:
    return f"{BOLD}{RED}{text}{RESET}"


def bold_blue(text: str) -> str:
    return f"{BOLD}{BLUE}{text}{RESET}"


def bold_magenta(text: str) -> str:
    return f"{BOLD}{MAGENTA}{text}{RESET}"


# ── Tag helpers (for [label] prefix style) ───────────────────────────

def tag(label: str, color_fn: callable = cyan) -> str:
    """Format a bracketed tag like [session] with color."""
    return color_fn(f"[{label}]")


# ── Horizontal rule ─────────────────────────────────────────────────

def rule(label: str, width: int, color_fn: callable = dim) -> str:
    """Centered label in a horizontal rule: ──── label ────"""
    padded = f" {label} "
    remaining = max(width - len(padded), 4)
    left = remaining // 2
    right = remaining - left
    line_char = "\u2500"  # ─
    return color_fn(f"{line_char * left}{padded}{line_char * right}")
