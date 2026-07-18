"""Text matching rules for automatic Skill discovery."""

from __future__ import annotations

import re

AUTO_SKILL_SEARCH_RESULT_LIMIT = 5
_AUTO_SKILL_SEARCH_MIN_LENGTH = 18
_AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH = 8
_AUTO_SKILL_SEARCH_KEYWORDS = (
    "如何",
    "怎么",
    "为什么",
    "帮我",
    "请帮",
    "修复",
    "排查",
    "实现",
    "设计",
    "分析",
    "搜索",
    "查找",
    "技能",
    "skill",
    "报错",
    "错误",
    "问题",
    "安装",
    "配置",
    "代码",
    "review",
    "评审",
    "重构",
    "优化",
)
_AUTO_SKILL_SEARCH_SKIP_RE = re.compile(
    r"^\s*(?:"
    r"你好|您好|嗨|哈喽|在吗|"
    r"hi|hello|hey|"
    r"好的|好|ok|okay|收到|明白|嗯|哦|行|可以|"
    r"继续|继续吧|接着|继续一下|"
    r"谢谢|多谢|thanks?|thx"
    r")[\s!！?？~。,.，、]*$",
    re.IGNORECASE,
)


def extract_message_text(message: object) -> str:
    if isinstance(message, str):
        return message.strip()
    if isinstance(message, list):
        parts: list[str] = []
        for item in message:
            if not isinstance(item, dict) or item.get("type") != "text":
                continue
            text = item.get("text")
            if isinstance(text, str) and text.strip():
                parts.append(text.strip())
        return "\n".join(parts).strip()
    return str(message).strip()


def query_fragments(query: str) -> set[str]:
    normalized = re.sub(r"\s+", "", query.lower())
    fragments: set[str] = {
        token for token in re.findall(r"[a-z0-9]+", normalized) if len(token) >= 2
    }
    for chunk in re.findall(r"[\u4e00-\u9fff]+", normalized):
        if len(chunk) >= 2:
            fragments.add(chunk)
        max_size = min(4, len(chunk))
        for size in range(2, max_size + 1):
            for index in range(len(chunk) - size + 1):
                fragments.add(chunk[index : index + size])
    return fragments


def matches_query(query: str, *texts: str) -> bool:
    lowered_texts = [text.lower() for text in texts if text]
    query_lower = query.lower()
    if any(query_lower in text or text in query_lower for text in lowered_texts):
        return True
    fragments = query_fragments(query)
    return any(fragment in text for fragment in fragments for text in lowered_texts)


def should_auto_search(message: object) -> bool:
    text = extract_message_text(message)
    if not text:
        return False

    normalized = re.sub(r"\s+", " ", text).strip()
    if not normalized or normalized.startswith("/"):
        return False
    if _AUTO_SKILL_SEARCH_SKIP_RE.fullmatch(normalized):
        return False
    if len(normalized) < _AUTO_SKILL_SEARCH_SKIP_SHORT_LENGTH:
        return False

    lowered = normalized.lower()
    if any(keyword in lowered for keyword in _AUTO_SKILL_SEARCH_KEYWORDS):
        return True
    if ("?" in normalized or "？" in normalized) and len(normalized) >= 6:
        return True
    return len(normalized) >= _AUTO_SKILL_SEARCH_MIN_LENGTH
