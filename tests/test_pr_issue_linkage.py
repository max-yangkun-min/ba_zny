from pathlib import Path

from scripts.check_pr_issue_linkage import validate_pr


def test_accepts_github_closing_keyword() -> None:
    assert validate_pr("feat: 新能力", "Closes #2271\n\n实现内容") == []


def test_rejects_plain_issue_reference() -> None:
    assert validate_pr("fix: 修复问题", "Refs #2271\n\n实现内容") == []


def test_rejects_missing_issue() -> None:
    assert validate_pr("feat: 新能力", "实现内容")


def test_accepts_multiple_closing_issues() -> None:
    assert validate_pr("fix: 联动修复", "Fixes #2271\nResolves #2272") == []


def test_allows_explicit_maintenance_exception() -> None:
    body = "No issue required: 仅更新依赖版本。"
    assert validate_pr("chore(deps): 更新依赖", body) == []


def test_rejects_exception_marker_on_implementation_pr() -> None:
    body = "No issue required: 这是实现改动。"
    assert validate_pr("refactor: 重构实现", body)
    assert validate_pr("chore(api): 添加计费行为", body)
    assert validate_pr("chore: 添加计费行为", body)


def test_ignores_closing_keyword_in_markdown_comment_or_fence() -> None:
    body = "<!-- Closes #2271 -->\n```text\nCloses #2272\n```"
    assert validate_pr("feat: 新能力", body)


def test_rejects_epic_only_linkage() -> None:
    assert validate_pr("feat: 子任务", "Closes #2270")
    assert validate_pr("feat: 子任务", "Closes #2270\nFixes #2270")


def test_accepts_child_issue_with_epic_reference() -> None:
    assert validate_pr("feat: 子任务", "Closes #2271\nRefs #2270") == []


def test_ignores_indented_code_and_longer_closing_fence() -> None:
    body = "```\nCloses #2271\n````\n\n    Closes #2272"
    assert validate_pr("feat: 新能力", body)


def test_requires_a_complete_fence_closer() -> None:
    body = "```text\n``` not a closer\nCloses #2271\n````"
    assert validate_pr("feat: 新能力", body)


def test_ignores_unterminated_html_comment() -> None:
    assert validate_pr("feat: 新能力", "<!-- hidden\nCloses #2271")


def test_four_space_fence_closer_stays_in_code_block() -> None:
    body = "```\n    ```\nCloses #2271\n````"
    assert validate_pr("feat: 新能力", body)


def test_fence_parsing_precedes_html_comment_stripping() -> None:
    body = "```\n<!-- hidden --> ````\nCloses #2271\n````"
    assert validate_pr("feat: 新能力", body)


def test_tab_after_spaces_is_indented_code() -> None:
    assert validate_pr("feat: 新能力", " \tCloses #2271")


def test_ignores_multiline_inline_code_span() -> None:
    body = "`示例\nCloses #2271\n示例`"
    assert validate_pr("feat: 新能力", body)


def test_inline_code_boundaries_are_parsed_before_comments() -> None:
    body = "``example\n`<!-- -->`\nCloses #2271\n``"
    assert validate_pr("feat: 新能力", body)


def test_closing_keyword_and_issue_stay_on_one_line() -> None:
    assert validate_pr("feat: 新能力", "Closes\n\n#2271")


def test_ignores_fence_inside_list_item() -> None:
    body = "- ~~~text\n  Closes #2271\n  ~~~"
    assert validate_pr("feat: 新能力", body)


def test_unmatched_inline_code_does_not_cross_blank_paragraph() -> None:
    assert validate_pr("feat: 新能力", "`未闭合\n\nCloses #2271") == []


def test_unmatched_inline_code_opener_preserves_later_declaration() -> None:
    assert validate_pr("feat: 新能力", "`未闭合\nCloses #2271", {"2271"}) == []
    assert validate_pr("feat: 新能力", "`example\n# Heading\nCloses #2271\n`other`", {"2271"}) == []
    assert validate_pr("feat: 新能力", "`example\n  # Heading\nCloses #2271\n`other`", {"2271"}) == []
    assert validate_pr("feat: 新能力", "prefix\\text `example\nRelated to #2271\nexample`", {"2271"})
    assert validate_pr("feat: 新能力", "`example\n- Related to #2271\n`other`", set()) == []


def test_issue_number_uses_ascii_digits() -> None:
    assert validate_pr("feat: 新能力", "Closes #１２３")


def test_requires_github_closing_reference() -> None:
    assert validate_pr("feat: 新能力", "Closes #2271", set())
    # The API result is authoritative; the body parser must not second-guess
    # GitHub's Markdown interpretation.
    assert validate_pr("feat: 新能力", "Closes #2271", {"2272"})
    assert validate_pr("feat: 新能力", "Closes #2271", {"2271"}) == []


def test_authoritative_references_handle_markdown_boundary() -> None:
    body = "Closes #2271\n\n`unterminated\n# Heading"
    assert validate_pr("feat: 新能力", body, {"2271"}) == []


def test_authoritative_references_reject_epic_only_regardless_of_count() -> None:
    assert validate_pr("feat: 子任务", "Closes #2270\nFixes #2270", {"2270"})


def test_maintenance_exception_does_not_depend_on_markdown_parser() -> None:
    body = "No issue required: dependency refresh"
    assert validate_pr("chore(deps): 更新依赖", body, set()) == []


def test_exception_must_be_in_first_paragraph() -> None:
    assert validate_pr("chore: 更新依赖", "<!-- No issue required: hidden -->", set())
    assert validate_pr("chore(deps): 更新依赖", "<!-- instructions -->\nNo issue required: visible", set()) == []
    assert validate_pr("chore: 更新依赖", "说明\n\nNo issue required: late", set())
    assert validate_pr("chore(deps): 更新依赖", "\n\nNo issue required: visible", set()) == []
    assert validate_pr("chore(deps): 更新依赖", "<!-- instructions -->\n\nNo issue required: visible", set()) == []
    assert validate_pr("chore: 更新依赖", "说明\n\nNo issue required: late")
    assert validate_pr("chore: 更新依赖", "No issue required: <!-- hidden -->", set())


def test_closing_reference_must_belong_to_this_repository() -> None:
    assert validate_pr("feat: 新能力", "Closes other/repo#2271", {"other/repo#2271"})
    assert validate_pr("feat: 新能力", "Closes #2271", {"blade-hq/blade-agent#2271"}) == []


def test_sidebar_only_reference_does_not_satisfy_body_contract() -> None:
    assert validate_pr("feat: 新能力", "关联 issue 但没有正文声明", {"blade-hq/blade-agent#2271"})
    assert validate_pr("feat: 新能力", "Closes #999999999", {"blade-hq/blade-agent#2271"})


def test_comment_fence_does_not_hide_later_authoritative_keyword() -> None:
    body = "<!--\n```text\n-->\nCloses #2271"
    assert validate_pr("feat: 新能力", body, {"blade-hq/blade-agent#2271"}) == []


def test_body_must_bind_authoritative_child_issue() -> None:
    refs = {"blade-hq/blade-agent#2270", "blade-hq/blade-agent#2271"}
    assert validate_pr("feat: 子任务", "Closes #2270", refs)


def test_qualified_closing_keyword_is_supported() -> None:
    assert validate_pr("feat: 新能力", "Closes blade-hq/blade-agent#2271", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 新能力", "Closes https://github.com/blade-hq/blade-agent/issues/2271", {"2271"}) == []
    assert validate_pr("feat: 新能力", "Closes https://github.com/Blade-HQ/Blade-Agent/issues/2271", {"2271"}) == []


def test_body_closing_declaration_must_be_first_line() -> None:
    assert validate_pr("feat: 新能力", "- 关联 issue：\n    Closes #2271", {"2271"}) == []
    assert validate_pr("feat: 新能力", "说明\nCloses #2271", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 新能力", "    Closes #2271", {"blade-hq/blade-agent#2271"})
    assert validate_pr("feat: 新能力", "\tCloses #2271", {"blade-hq/blade-agent#2271"})
    assert validate_pr("feat: 新能力", "Closes #2271 ", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("chore: 更新依赖", "    No issue required: reason", set())


def test_related_reference_trailing_whitespace_is_normalized() -> None:
    assert validate_pr(
        "feat: 部分工作",
        "Related to #2271 \nCloses #2272",
        {"2272"},
        {"2271"},
    ) == []


def test_offline_fallback_rejects_qualified_foreign_issue() -> None:
    assert validate_pr("feat: 新能力", "Closes other/repo#2271")
    assert validate_pr("feat: 子任务", "Closes blade-hq/blade-agent#2270")


def test_accepts_structured_non_closing_reference() -> None:
    assert validate_pr("feat: 部分工作", "Related to #2271", set()) == []
    assert validate_pr("feat: 部分工作", "Related to #2271") == []
    assert validate_pr("feat: 部分工作", "Related to #999999999", set(), {"2271"})
    assert validate_pr("feat: 部分工作", "Refs #2271", set()) == []
    assert validate_pr("feat: 部分工作", "References #2271", set()) == []
    assert validate_pr("feat: 部分工作", "Related to https://github.com/blade-hq/blade-agent/issues/2271", set()) == []
    assert validate_pr("feat: 部分工作", "- Related to #2271", set()) == []
    assert validate_pr("feat: 部分工作", "    Related to #2271", set())
    assert validate_pr("feat: 子任务", "Related to #2270\nCloses #2271", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 子任务", "Related to #2270", set())


def test_non_closing_foreign_reference_is_rejected() -> None:
    assert validate_pr("feat: 部分工作", "Related to other/repo#2271", set())
    assert validate_pr("feat: 部分工作", "Related to other/repo#2271")
    assert validate_pr("feat: 部分工作", "Related to blade-hq/blade-agent#2271", set()) == []
    assert validate_pr("feat: 部分工作", "Related to Blade-HQ/Blade-Agent#2271", set()) == []
    assert validate_pr("feat: 新能力", "<!-- hidden\n--> Closes #2271", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 混合", "Related to #999999999\nCloses #2271", {"blade-hq/blade-agent#2271"}, {"2271"})
    assert validate_pr("refactor(tool): 清理脚本", "No issue required: internal cleanup", set()) == []
    assert validate_pr("chore(tool): 清理检查脚本", "No issue required: internal cleanup", set()) == []


def test_authoritative_closing_set_rejects_foreign_issue() -> None:
    assert validate_pr(
        "feat: 新能力",
        "Closes #2271",
        {"blade-hq/blade-agent#2271", "other/repo#42"},
    )


def test_invalid_fence_info_does_not_hide_keyword() -> None:
    body = "```text`example\n\nCloses #2271"
    assert validate_pr("feat: 新能力", body, {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 新能力", "<code>\nCloses #2271\n</code>", {"blade-hq/blade-agent#2271"})
    assert validate_pr("feat: 新能力", "<code>\n</code> Closes #2271", {"blade-hq/blade-agent#2271"}) == []
    assert validate_pr("feat: 新能力", "~~~ text `sample`\nRelated to #2271\n~~~", {"2271"})
    assert validate_pr("feat: 新能力", "\\\\`example\nRelated to #2271\n\\\\`", {"2271"})
    assert validate_pr("feat: 新能力", "<code>\n</code > Closes #2271", {"blade-hq/blade-agent#2271"}) == []


def test_html_code_tag_inside_inline_code_does_not_hide_later_keyword() -> None:
    body = "`<code>`\n\nCloses #2271"
    assert validate_pr("feat: 新能力", body, {"blade-hq/blade-agent#2271"}) == []


def test_rejects_unmatched_extra_closing_declaration() -> None:
    body = "Closes #999999999\nCloses #2271"
    assert validate_pr("feat: 新能力", body, {"blade-hq/blade-agent#2271"})


def test_workflow_tracks_linkage_validator_in_python_filter() -> None:
    workflow = Path(".github/workflows/ci.yml").read_text()
    assert "- 'scripts/check_pr_issue_linkage.py'" in workflow
    assert "closingIssuesReferences(first:100)" in workflow


def test_inline_code_requires_an_exact_closing_run() -> None:
    body = "`示例\n```\n``\nCloses #2271\n`"
    assert validate_pr("feat: 新能力", body)


def test_ignores_raw_html_pre_code_block() -> None:
    body = "<pre>\nCloses #2271\n</pre>"
    assert validate_pr("feat: 新能力", body)


def test_fence_inside_raw_preformatted_block_does_not_hide_keyword() -> None:
    body = "<pre>\n```\n</pre>\nCloses #2271"
    assert validate_pr("feat: 新能力", body, {"blade-hq/blade-agent#2271"}) == []


def test_raw_html_pre_offset_respects_visible_prefix() -> None:
    body = "intro <pre>x</pre>\n\nCloses #2271"
    assert validate_pr("feat: 新能力", body) == []
