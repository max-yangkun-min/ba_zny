"""Validate the issue linkage contract for blade-agent pull requests."""

from __future__ import annotations

import os
import re
import sys


CLOSING_KEYWORD = re.compile(
    r"(?im)^[ \t]*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]+(?:[\w.-]+/[\w.-]+)?#([0-9]+)\b"
)
BODY_CLOSING_REFERENCE = re.compile(
    r"(?im)^ {0,3}(?:(?:[-+*]|\d+[.)])[ \t]+)?(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]+((?:[\w.-]+/[\w.-]+)?#[0-9]+|https://github\.com/blade-hq/blade-agent/issues/[0-9]+)[ \t]*$"
)
RELATED_REFERENCE = re.compile(r"(?im)^ {0,3}(?:(?:[-+*]|\d+[.)])[ \t]+)?(?:Related to|Refs|Reference|References) (?:(?:[\w.-]+/[\w.-]+)?#[0-9]+|https://github\.com/blade-hq/blade-agent/issues/[0-9]+)[ \t]*$")
EPIC_CLOSING_KEYWORD = re.compile(
    r"(?im)^[ \t]*(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)[ \t]+#2270\b"
)
EXCEPTION_TITLE = re.compile(
    r"^(?:(?:docs|ci|build)(?:\([^)]*\))?:\s+|"
    r"chore\((?:deps|dependency|dependencies|tool)\):\s+|"
    r"refactor\(tool\):\s+)",
    re.I,
)
EXCEPTION_MARKER = re.compile(r"(?im)^\s*No issue required:\s*\S.+$")


def _first_paragraph_exception(body: str) -> bool:
    """Recognize the template declaration without parsing all Markdown."""
    remaining = body
    remaining = re.sub(r"^(?:[ \t]*\n)+", "", remaining)
    while remaining.startswith("<!--"):
        end = remaining.find("-->", 4)
        if end < 0:
            return False
        remaining = remaining[end + 3 :]
        remaining = re.sub(r"^(?:[ \t]*\n)+", "", remaining)
    first_paragraph = re.split(r"\n\s*\n", remaining, maxsplit=1)[0]
    match = EXCEPTION_MARKER.fullmatch(first_paragraph)
    if first_paragraph != first_paragraph.lstrip():
        return False
    if not match:
        return False
    reason = first_paragraph.split(":", 1)[1].strip()
    return "<" not in reason and ">" not in reason and "`" not in reason


def _is_local_issue(reference: str) -> bool:
    if "https://github.com/blade-hq/blade-agent/issues/" in reference.lower():
        return True
    if reference.lower().startswith("https://github.com/blade-hq/blade-agent/issues/"):
        return True
    if "/" not in reference:
        return True
    token = reference.rsplit(None, 1)[-1]
    return token.lower().startswith("blade-hq/blade-agent#")


def _issue_number(reference: str) -> str:
    if "/issues/" in reference.lower():
        return reference.rsplit("/issues/", 1)[-1].strip()
    return reference.rsplit("#", 1)[-1].strip()
def _visible_body(body: str) -> str:
    """Remove Markdown regions that GitHub does not render as PR text."""
    lines = body.splitlines()
    visible: list[str] = []
    fence_char: str | None = None
    fence_length = 0
    html_comment_open = False
    html_pre_open = False
    html_code_open = False
    inline_code_length: int | None = None
    for line_index, line in enumerate(lines):
        if not line.strip() and inline_code_length is not None:
            inline_code_length = None
        if html_comment_open:
            if "-->" in line:
                html_comment_open = False
                line = line.split("-->", 1)[1]
            else:
                continue
        if html_code_open:
            if re.search(r"</code\s*>", line, re.I):
                html_code_open = False
                line = re.split(r"</code\s*>", line, maxsplit=1, flags=re.I)[1]
            else:
                continue
        if html_pre_open:
            end = re.search(r"</pre\s*>", line, re.I)
            if end is None:
                continue
            html_pre_open = False
            line = line[end.end() :]
        if fence_char is not None:
            closing_fence = re.match(
                r"^(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+)? {0,3}(`{3,}|~{3,})\s*$",
                line,
            )
            if (
                closing_fence
                and closing_fence.group(1)[0] == fence_char
                and len(closing_fence.group(1)) >= fence_length
            ):
                fence_char = None
            continue
        fence = re.match(
            r"^(?: {0,3}(?:[-+*]|\d+[.)])[ \t]+)? {0,3}(`{3,}(?!.*`)|~{3,})(?:.*)?$",
            line,
        )
        if fence:
            fence_char = fence.group(1)[0]
            fence_length = len(fence.group(1))
            continue
        is_list_continuation = False
        for previous in reversed(lines[:line_index]):
            if not previous.strip():
                break
            if re.match(r"^ {0,3}(?:[-+*]|\d+[.)])[ \t]+", previous):
                is_list_continuation = True
                break
            if len(previous) - len(previous.lstrip(" ")) < 4:
                break
        if (
            len(line.expandtabs(4)) - len(line.expandtabs(4).lstrip(" ")) >= 4
            and not is_list_continuation
        ):
            continue
        output: list[str] = []
        cursor = 0
        while cursor < len(line):
            if inline_code_length is not None:
                delimiter_length = inline_code_length
                delimiter = re.search(
                    rf"(?<!`)`{{{delimiter_length}}}(?!`)", line[cursor:]
                )
                if delimiter is None:
                    future_lines = []
                    for future_line in lines[line_index + 1 :]:
                        if not future_line.strip() or re.match(
                            r"^ {0,3}(?:#{1,6}(?:[ \t]|$)|[-+*][ \t]+|\d+[.)][ \t]+|(?:=+|-+)[ \t]*$)",
                            future_line,
                        ):
                            break
                        future_lines.append(future_line)
                    future_delimiter = any(
                        re.search(
                            rf"(?<!`)`{{{delimiter_length}}}(?!`)", future_line
                        )
                        for future_line in future_lines
                    )
                    if not future_delimiter:
                        output.append(line[cursor:])
                        inline_code_length = None
                    cursor = len(line)
                    break
                inline_code_length = None
                cursor += delimiter.end()
                continue
            if html_pre_open:
                end = re.search(r"</pre\s*>", line[cursor:], re.I)
                if end is None:
                    break
                html_pre_open = False
                cursor += end.end()
                continue
            if html_comment_open:
                end = line.find("-->", cursor)
                if end < 0:
                    cursor = len(line)
                    break
                html_comment_open = False
                cursor = end + 3
                continue
            start = line.find("<!--", cursor)
            code_start = next(
                (
                    i
                    for i in range(cursor, len(line))
                    if line[i] == "`"
                    and (
                        len(line[:i]) - len(line[:i].rstrip("\\"))
                    ) % 2 == 0
                ),
                -1,
            )
            pre_match = re.search(r"<pre(?:\s[^>]*)?>", line[cursor:], re.I)
            code_match = re.search(r"<code(?:\s[^>]*)?>", line[cursor:], re.I)
            pre_start = cursor + pre_match.start() if pre_match else -1
            code_start_html = cursor + code_match.start() if code_match else -1
            if pre_start >= 0 and (code_start_html < 0 or pre_start < code_start_html) and (start < 0 or pre_start < start):
                output.append(line[cursor:pre_start])
                content_start = cursor + pre_match.end()
                end = re.search(r"</pre\s*>", line[content_start:], re.I)
                if end is None:
                    html_pre_open = True
                    break
                cursor = content_start + end.end()
                continue
            if code_start_html >= 0 and (
                code_start < 0 or code_start_html < code_start
            ) and (start < 0 or code_start_html < start):
                end = re.search(r"</code\s*>", line[code_match.end() :], re.I)
                if end is None:
                    html_code_open = True
                cursor = len(line) if end is None else code_match.end() + end.end()
                continue
            if code_start >= 0 and (start < 0 or code_start < start) and (
                pre_start < 0 or code_start < pre_start
            ):
                output.append(line[cursor:code_start])
                run = re.match(r"`+", line[code_start:]).group(0)
                inline_code_length = len(run)
                cursor = code_start + inline_code_length
                continue
            if pre_start >= 0 and (
                code_start < 0 or pre_start < code_start
            ) and (start < 0 or pre_start < start):
                output.append(line[cursor:pre_start])
                content_start = cursor + pre_match.end()
                end = re.search(r"</pre\s*>", line[content_start:], re.I)
                if end is None:
                    html_pre_open = True
                    break
                cursor = content_start + end.end()
                continue
            if start < 0:
                output.append(line[cursor:])
                break
            output.append(line[cursor:start])
            end = line.find("-->", start + 4)
            if end < 0:
                html_comment_open = True
                break
            cursor = end + 3
        visible.append("".join(output))
    return "\n".join(visible)


def validate_pr(
    title: str, body: str, actual_issue_numbers: set[str] | None = None,
    verified_related_issues: set[str] | None = None,
) -> list[str]:
    """Return actionable errors, or an empty list when the PR is valid."""
    visible_body = _visible_body(body)
    visible_lines = visible_body.splitlines()
    for index in range(1, len(visible_lines)):
        if re.match(r"^ {4}(?:\S)", visible_lines[index]):
            for previous in reversed(visible_lines[:index]):
                if re.match(r"^ {0,3}(?:[-+*]|\d+[.)])[ \t]+", previous):
                    visible_lines[index] = visible_lines[index][4:]
                    break
                if not re.match(r"^ {4}", previous):
                    break
    visible_body = "\n".join(visible_lines)

    # GitHub's parsed closing references are authoritative.  In CI this value
    # is always supplied by the GraphQL API, so do not attempt to reimplement
    # GitHub Markdown parsing to decide whether a link exists or whether it is
    # only the epic.  The parser below remains a useful offline fallback for
    # callers that cannot query GitHub.
    if actual_issue_numbers is not None:
        # Keep the authoritative set for Markdown semantics; only use the
        # literal body numbers to prove the contract names that same issue.
        body_references = BODY_CLOSING_REFERENCE.findall(visible_body)
        related_references = RELATED_REFERENCE.findall(visible_body)
        if any(not _is_local_issue(reference) for reference in related_references):
            return ["关联 issue 必须属于 blade-agent 仓库。"]
        if verified_related_issues is not None:
            related_numbers = {
                reference.rsplit("#", 1)[-1].strip()
                for reference in related_references
            }
            if not related_numbers.issubset(verified_related_issues):
                return ["Related to/Refs 必须关联真实存在的 blade-agent issue。"]
        if not actual_issue_numbers:
            related_numbers = {
                _issue_number(reference) for reference in related_references
            }
            if related_numbers == {"2270"}:
                return ["子任务 PR 不能只关联 epic #2270。"]
            first_line = next((line for line in body.splitlines() if line.strip()), "")
            if RELATED_REFERENCE.fullmatch(first_line):
                if not _is_local_issue(first_line.split(None, 2)[-1]):
                    return ["关联 issue 必须属于 blade-agent 仓库。"]
                related_number = first_line.rsplit("#", 1)[-1].strip()
                if verified_related_issues is not None and related_number not in verified_related_issues:
                    return ["Related to/Refs 必须关联真实存在的 blade-agent issue。"]
                return []
            if RELATED_REFERENCE.search(visible_body):
                return []
            if EXCEPTION_TITLE.match(title) and _first_paragraph_exception(body):
                return []
            return ["GitHub 未解析出任何 closing issue，不能仅凭正文数字认定绑定成功。"]
        if not body_references:
            return ["PR 正文必须包含 closing keyword，不能只依赖 Development sidebar 关联。"]
        if any(not _is_local_issue(reference) for reference in body_references):
            return ["closing issue 必须属于 blade-agent 仓库。"]
        if any(not _is_local_issue(reference) for reference in actual_issue_numbers):
            return ["closing issue 必须属于 blade-agent 仓库。"]
        local_issues = {
            _issue_number(reference)
            for reference in actual_issue_numbers
            if _is_local_issue(reference)
        }
        if not local_issues:
            return ["closing issue 必须属于 blade-agent 仓库。"]
        declared_local_issues = {
            _issue_number(reference)
            for reference in body_references
            if _is_local_issue(reference)
        }
        if declared_local_issues - local_issues:
            return ["PR 正文的 closing keyword 必须绑定实际的本仓库 issue。"]
        body_local_issues = declared_local_issues & local_issues
        if not body_local_issues:
            return ["PR 正文的 closing keyword 必须绑定实际的本仓库 issue。"]
        if local_issues - body_local_issues:
            return ["每个 GitHub closing issue 都必须在 PR 正文中显式声明。"]
        child_issues = local_issues - {"2270"}
        if not child_issues or not body_local_issues & child_issues:
            return ["子任务 PR 不能只绑定 epic #2270，必须绑定对应的子任务 issue。"]
        return []

    body_references = BODY_CLOSING_REFERENCE.findall(visible_body)
    closing_matches = [_issue_number(reference) for reference in body_references]
    if any(not _is_local_issue(reference) for reference in body_references):
        return ["closing issue 必须属于 blade-agent 仓库。"]
    related_references = RELATED_REFERENCE.findall(visible_body)
    if related_references:
        if any(not _is_local_issue(reference) for reference in related_references):
            return ["关联 issue 必须属于 blade-agent 仓库。"]
        return []
    if closing_matches and not all(issue_number == "2270" for issue_number in closing_matches):
        return []

    if EXCEPTION_TITLE.match(title) and _first_paragraph_exception(body):
        return []

    return [
        "PR 正文必须包含 GitHub closing keyword（例如 `Closes #123`、`Fixes #123` 或 `Resolves #123`）。",
        "仅 docs/chore/ci/build 维护类 PR 可例外，且必须在正文写明 `No issue required: <原因>`。",
    ]


def main() -> int:
    title = os.environ.get("PR_TITLE", "")
    body = os.environ.get("PR_BODY", "")
    actual_raw = os.environ.get("PR_CLOSING_ISSUES")
    actual = None if actual_raw is None else {item for item in actual_raw.split(",") if item}
    related_raw = os.environ.get("PR_VERIFIED_RELATED_ISSUES")
    related = None if related_raw is None else {item for item in related_raw.split(",") if item}
    errors = validate_pr(title, body, actual, related)
    if errors:
        for error in errors:
            print(f"::error::{error}")
        return 1
    print("PR issue linkage 校验通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
