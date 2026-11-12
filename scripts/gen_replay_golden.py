"""Regenerate ba/internal/host/replay/testdata/golden.json.

The replay decision layer (``is_same_intent``, ``is_same_replay_input``,
``extract_message_text``, ``_non_text_signature``) is being moved to Go so the
runner can judge a replay slice without a Python round trip. Go must reproduce
Python's answers exactly, including its use of difflib's SequenceMatcher, so the
expected values are recorded from Python rather than restated by hand:

    uv run python scripts/gen_replay_golden.py
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from blade_agent.host.orchestrator.replay import (
    _non_text_signature,
    _normalize_text,
    extract_message_text,
    is_same_intent,
    is_same_replay_input,
)

REPO_ROOT = Path(__file__).resolve().parent.parent
OUTPUT = (
    REPO_ROOT / "ba" / "internal" / "host" / "replay" / "testdata" / "golden.json"
)

# Pairs chosen to pin the exact thresholds (0.9 under 8 chars, 0.78 above),
# the negation check that runs before similarity, and the empty-input rule.
INTENT_PAIRS: list[tuple[str, str]] = [
    # identical after normalization
    ("读取 pom.xml", "读取 pom。xml"),
    ("hello, world!", "hello world"),
    ("", ""),
    # one side empty short-circuits to equality, never to similarity
    ("", "hello"),
    ("hello", ""),
    ("   ", "hello"),
    # negation must beat similarity
    ("不要删除文件", "删除文件"),
    ("别改这个", "改这个"),
    ("no delete", "delete"),
    ("not ready", "ready"),
    ("禁止部署", "禁止部署吧"),
    # short inputs use the 0.9 threshold
    ("abc", "abd"),
    ("abcd", "abce"),
    ("测试用例", "测试用列"),
    # long inputs use the 0.78 threshold
    ("请把这份合同里的甲方名称改成乙方公司", "请把这份合同里的甲方名称改成丙方公司"),
    ("summarize this document into three bullets", "summarize this doc into three bullets"),
    ("completely different wording here", "nothing in common at all"),
    # similarity right around the two thresholds
    ("abcdefgh", "abcdefgx"),
    ("abcdefghi", "abcdefgxy"),
    ("aaaaaaaaaaaaaaaaaaaa", "aaaaaaaaaaaaaaaaaaab"),
    ("0123456789abcdefghij", "0123456789abcdefghik"),
    # difflib enables autojunk from 200 elements: a rune repeated enough times is
    # pruned from the index, so a rotation that "looks" almost identical scores
    # near zero. Go must reproduce the pruning or it accepts the wrong request.
    ("x" + "a" * 200, "a" * 200 + "x"),
    ("a" * 250 + "b", "b" + "a" * 250),
]

CONTENT_CASES: list[object] = [
    "plain string",
    "  padded  ",
    [{"type": "text", "text": "first"}, {"type": "text", "text": "second"}],
    [{"type": "text", "text": "only"}],
    [{"type": "image", "url": "http://x/y.png"}],
    [
        {"type": "text", "text": "look"},
        {"type": "image", "url": "http://x/y.png"},
    ],
    [],
    None,
    42,
    1.0,
    1,
    1.5,
    -0.0,
    [{"type": "text", "text": ""}],
    [{"type": "file", "name": "a.pdf", "path": "/tmp/a.pdf"}],
    [{"type": "text", "text": "look"}, {"type": "file", "path": "/tmp/a.pdf"}],
]


def encode_content(value):
    """Tag numeric scalars so the Go fixture can rebuild Python's exact type.

    Plain JSON cannot carry the int/float distinction: a strict decoder yields
    float64 for both, and str(1) != str(1.0). Everything else stays untouched.
    """
    if isinstance(value, bool) or value is None:
        return value
    if isinstance(value, float):
        return {"__py_float__": repr(value)}
    if isinstance(value, int):
        return {"__py_int__": str(value)}
    if isinstance(value, list):
        return [encode_content(item) for item in value]
    if isinstance(value, dict):
        return {key: encode_content(item) for key, item in value.items()}
    return value


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--out",
        type=Path,
        default=OUTPUT,
        help="write here instead of the tracked fixture (used by the staleness test)",
    )
    args = parser.parse_args()

    golden = {
        "extractText": [
            {"content": encode_content(content), "text": extract_message_text(content)}
            for content in CONTENT_CASES
        ],
        "nonTextSignature": [
            {"content": encode_content(content), "signature": list(_non_text_signature(content))}
            for content in CONTENT_CASES
        ],
        "normalizeText": [
            {"raw": raw, "normalized": _normalize_text(raw)}
            for raw in [
                "读取 pom.xml",
                "Hello, World!",
                "  空格  和\t制表 ",
                "中文，标点。都要！去掉？",
                "引号\"'“”‘’和（括号）[方括号]【全角】",
                # Python's \\s is Unicode-aware; NBSP and ideographic space are
                # stripped, Go's ASCII-only \\s would keep them.
                "a\u00a0b",
                "a\u3000b",
                "a\u2009b",
                # Full lowercase mapping differs from Go's simple rune mapping:
                # Python maps U+0130 to "i" plus a combining dot.
                "\u0130",
                # Unicode whitespace only
                "\u00a0\u3000",
                "",
            ]
        ],
        "sameIntent": [
            {"actual": a, "expected": b, "same": is_same_intent(a, b)}
            for a, b in INTENT_PAIRS
        ],
        "sameReplayInput": [
            {"actual": encode_content(a), "expected": encode_content(b), "same": is_same_replay_input(a, b)}
            for a, b in [
                ("hello", "hello"),
                ("hello", "HELLO"),
                ("读取 pom.xml", "读取 pom。xml"),
                ("不要删除文件", "删除文件"),
                ([{"type": "text", "text": "hi"}], [{"type": "text", "text": "hi"}]),
                (
                    [{"type": "text", "text": "look"}, {"type": "image", "url": "http://x/y.png"}],
                    [{"type": "text", "text": "look"}, {"type": "image", "url": "http://x/y.png"}],
                ),
                (
                    [{"type": "text", "text": "look"}, {"type": "image", "url": "http://x/z.png"}],
                    [{"type": "text", "text": "look"}, {"type": "image", "url": "http://x/y.png"}],
                ),
                (
                    [{"type": "image", "url": "http://x/y.png"}, {"type": "text", "text": "look"}],
                    [{"type": "text", "text": "look"}, {"type": "image", "url": "http://x/y.png"}],
                ),
                ("hello", [{"type": "text", "text": "hello"}]),
            ]
        ],
    }
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(
        json.dumps(golden, ensure_ascii=False, indent=1, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    print(f"wrote {args.out}")


if __name__ == "__main__":
    main()
