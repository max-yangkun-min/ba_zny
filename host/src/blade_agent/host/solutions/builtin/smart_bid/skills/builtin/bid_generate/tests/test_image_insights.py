"""image_insights 字段抽取回归测试。

直接运行：
    python tests/test_image_insights.py

回归覆盖的失败案例（来自 0602-0833-g5og / 0602-0825-gzcc session）：
- 多张安全员证（不同持证人）让 项目负责人姓名 候选冲突 → 字段被丢弃
- 安全员B证 编号被错误同步到 项目负责人安全证书编号 → 同样冲突
- `（待确认）` 占位被当作有效字段进入字段池
"""

from __future__ import annotations

import sys
import tempfile
from pathlib import Path

_HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(_HERE.parent))

from image_insights import clean_value, load_image_insights  # noqa: E402


def _make_workspace(markdown: str) -> Path:
    tmp = Path(tempfile.mkdtemp(prefix="bid-skill-test-"))
    insights = tmp / "图片识别"
    insights.mkdir(parents=True, exist_ok=True)
    (insights / "图片识别-第01批.md").write_text(markdown, encoding="utf-8")
    return tmp


def test_only_construction_engineer_maps_project_manager():
    markdown = """# 图片识别结果 - 第 1 批

## 图片 1
- 文件路径: /tmp/吴章鹏二级建造师证--市政、机电.jpg
- 文件名: 吴章鹏二级建造师证--市政、机电.jpg
- 材料类型: 建造师证
- 所属部分: 资格文件其他资料
- 建议附件标题: 吴章鹏二级建造师证
- 识别可信度: 高
- 摘要: 二级建造师证，专业市政、机电
- 识别字段:
  - 姓名: 吴章鹏
  - 证书类型: 二级建造师
  - 专业: 市政、机电
  - 有效期: 2026 年 3 月 22 日
- 待确认: 无

## 图片 2
- 文件路径: /tmp/张慧英安全员B证.jpg
- 文件名: 张慧英安全员B证.jpg
- 材料类型: 安全员证
- 所属部分: 资格文件其他资料
- 建议附件标题: 张慧英安全员B证
- 识别可信度: 高
- 摘要: 安全员 B 证
- 识别字段:
  - 姓名: 张慧英
  - 证书类型: 安全员 B 证
  - 编号: B350521000999
- 待确认: 无

## 图片 3
- 文件路径: /tmp/陈少军安全员C证.jpg
- 文件名: 陈少军安全员C证.jpg
- 材料类型: 安全员证
- 所属部分: 资格文件其他资料
- 建议附件标题: 陈少军安全员C证
- 识别可信度: 高
- 摘要: 安全员 C 证
- 识别字段:
  - 姓名: 陈少军
  - 证书类型: 安全员 C 证
  - 编号: C350521000111
- 待确认: 无
"""
    workspace = _make_workspace(markdown)
    loaded = load_image_insights(workspace)
    fields = loaded["fields"]
    assert fields.get("项目负责人姓名") == "吴章鹏", fields
    # 安全员证的姓名不得污染项目负责人字段
    assert "张慧英" not in fields.values(), fields
    assert "陈少军" not in fields.values(), fields


def test_project_manager_own_safety_b_cert_is_picked_up():
    markdown = """# 图片识别结果 - 第 1 批

## 图片 1
- 文件路径: /tmp/吴章鹏二级建造师证.jpg
- 文件名: 吴章鹏二级建造师证.jpg
- 材料类型: 建造师证
- 建议附件标题: 吴章鹏二级建造师证
- 摘要: 二级建造师证
- 识别字段:
  - 姓名: 吴章鹏
  - 证书类型: 二级建造师

## 图片 2
- 文件路径: /tmp/吴章鹏安全员B证.jpg
- 文件名: 吴章鹏安全员B证.jpg
- 材料类型: 安全员证
- 建议附件标题: 吴章鹏安全员B证
- 摘要: 安全员 B 证
- 识别字段:
  - 姓名: 吴章鹏
  - 证书类型: 安全员 B 证
  - 编号: B999

## 图片 3
- 文件路径: /tmp/张慧英安全员B证.jpg
- 文件名: 张慧英安全员B证.jpg
- 材料类型: 安全员证
- 建议附件标题: 张慧英安全员B证
- 摘要: 安全员 B 证
- 识别字段:
  - 姓名: 张慧英
  - 证书类型: 安全员 B 证
  - 编号: B000
"""
    workspace = _make_workspace(markdown)
    loaded = load_image_insights(workspace)
    fields = loaded["fields"]
    assert fields.get("项目负责人姓名") == "吴章鹏", fields
    # 只有项目负责人本人的 B 证编号才会进入安全证书字段
    assert fields.get("项目负责人安全证书编号") == "B999", fields
    assert fields.get("安全生产考核合格证书") == "B999", fields


def test_placeholder_in_brackets_is_filtered():
    markdown = """# 图片识别结果 - 第 1 批

## 图片 1
- 文件路径: /tmp/陈文勇中级工程师证.jpg
- 文件名: 陈文勇中级工程师证.jpg
- 材料类型: 职称证书
- 建议附件标题: 陈文勇中级工程师证
- 摘要: 中级工程师
- 识别字段:
  - 姓名: 陈文勇
  - 职称: 中级工程师
  - 学历: （待确认）
  - 毕业院校: (待补充)
  - 证书编号: 暂无
"""
    workspace = _make_workspace(markdown)
    loaded = load_image_insights(workspace)
    fields = loaded["fields"]
    assert fields.get("职称") == "中级工程师", fields
    # 带括号的占位词不得进入候选池
    assert "学历" not in fields, fields
    assert "毕业院校" not in fields, fields
    assert "证书编号" not in fields, fields


def test_legal_rep_id_cross_match_when_id_card_present():
    markdown = """# 图片识别结果 - 第 1 批

## 图片 1
- 文件路径: /tmp/营业执照.jpg
- 文件名: 营业执照.jpg
- 材料类型: 营业执照
- 建议附件标题: 营业执照副本
- 摘要: 法定代表人黄照兵
- 识别字段:
  - 投标人名称: 福建省一米建设发展有限公司
  - 法定代表人姓名: 黄照兵

## 图片 2
- 文件路径: /tmp/黄照兵身份证.jpg
- 文件名: 黄照兵身份证.jpg
- 材料类型: 身份证
- 建议附件标题: 黄照兵身份证
- 摘要: 黄照兵身份证人像面
- 识别字段:
  - 姓名: 黄照兵
  - 身份证号码: 350521198001011234
"""
    workspace = _make_workspace(markdown)
    loaded = load_image_insights(workspace)
    fields = loaded["fields"]
    assert fields.get("法定代表人姓名") == "黄照兵", fields
    assert fields.get("法定代表人身份证号") == "350521198001011234", fields


def test_cert_holder_alias_flat_format():
    """覆盖 0602-0825-gzcc 用过的非标格式：没有 `识别字段:` 嵌套，使用 `证书持有人`。"""
    markdown = """# 图片识别结果 - 第 1 批

## 图片 1
- 文件名: 吴章鹏二级建造师证--市政、机电.jpg
- 文件路径: /tmp/吴章鹏二级建造师证.jpg
- 材料类型: 建造师证
- 证书持有人: 吴章鹏
- 证书类型: 二级建造师（市政、机电）
- 所属部分: 资格文件其他资料
- 建议附件标题: 吴章鹏二级建造师证

## 图片 2
- 文件名: 张慧英安全员B证.jpg
- 文件路径: /tmp/张慧英安全员B证.jpg
- 材料类型: 安全员证
- 证书持有人: 张慧英
- 证书类型: 安全员 B 证
"""
    workspace = _make_workspace(markdown)
    loaded = load_image_insights(workspace)
    fields = loaded["fields"]
    assert fields.get("项目负责人姓名") == "吴章鹏", fields
    # 安全员证的姓名不得污染
    assert "张慧英" not in fields.values(), fields


def test_clean_value_basics():
    assert clean_value("（待确认）") == ""
    assert clean_value("(待补充)") == ""
    assert clean_value("暂无") == ""
    assert clean_value("无锡市") == "无锡市"  # 不能误删
    assert clean_value("（部分内容）") == "（部分内容）"  # 真实内容保留
    assert clean_value("<值或空>") == ""


def test_classify_image_by_filename_recognizes_common_materials():
    from image_insights import classify_image_by_filename

    cases = {
        "营业执照-副本.jpg": ("营业执照", "资格文件其他资料"),
        "陈少军安全员B证.png": ("安全员证（B证）", "资格文件其他资料"),
        "陈文勇建造师注册证书.png": ("建造师证", "资格文件其他资料"),
        "建筑业企业资质证书.jpg": ("资质证书", "资格文件其他资料"),
        "安全生产许可证.png": ("安全生产许可证", "资格文件其他资料"),
        "黄照兵法人身份证正面.jpg": ("法定代表人身份证", "资格文件其他资料"),
        "基本户开户许可证.jpg": ("开户信息", "资格文件其他资料"),
        "投标函扫描件.jpg": ("商务材料", "商务文件其他资料"),
        "未知内容.jpg": ("其他", "不确定"),
    }
    for name, (expected_mt, expected_sec) in cases.items():
        rec = classify_image_by_filename(Path(name))
        assert rec["材料类型"] == expected_mt, f"{name!r} 材料类型: 期望 {expected_mt}, 实际 {rec['材料类型']}"
        assert rec["所属部分"] == expected_sec, f"{name!r} 所属部分: 期望 {expected_sec}, 实际 {rec['所属部分']}"


def test_make_image_reading_batches_filename_only_mode():
    from image_insights import make_image_reading_batches

    ws = Path(tempfile.mkdtemp(prefix="lite-mode-test-"))
    images = [
        ws / "营业执照.jpg",
        ws / "陈文勇建造师注册证书.png",
        ws / "基本户开户许可证.jpg",
    ]
    for img in images:
        img.write_bytes(b"fake")
    manifest = make_image_reading_batches(
        workspace=ws,
        images=images,
        mode="filename_only",
    )
    assert manifest["status"] == "lite_mode_complete", manifest
    assert manifest["mode"] == "filename_only"
    assert manifest["do_not_fork"] is True
    assert manifest["next_action"] == "collect_image_insights"
    assert "batches" not in manifest, "lite 模式不应返回 batches，避免主智能体误读"
    assert "execution_waves" not in manifest, "lite 模式不应返回 execution_waves"
    out = Path(manifest["output_file"])
    assert out.is_file()
    content = out.read_text(encoding="utf-8")
    assert "营业执照" in content
    assert "建造师证" in content
    assert "开户信息" in content


def test_make_image_reading_batches_default_content_mode_still_forks():
    from image_insights import make_image_reading_batches

    ws = Path(tempfile.mkdtemp(prefix="content-mode-test-"))
    images = [ws / "test.jpg"]
    images[0].write_bytes(b"fake")
    manifest = make_image_reading_batches(workspace=ws, images=images)
    assert manifest["status"] == "ready", manifest
    assert manifest["batch_count"] >= 1
    # 不再传 forbid_user_questions（避免父 fork 后丢失 AskUserQuestion）；
    # 子智能体不提问由其提示词约束
    assert "forbid_user_questions" not in manifest["batches"][0]["agent_arguments"], manifest
    assert manifest["batches"][0]["agent_arguments"]["prompt"]


def main() -> None:
    tests = [
        test_only_construction_engineer_maps_project_manager,
        test_project_manager_own_safety_b_cert_is_picked_up,
        test_placeholder_in_brackets_is_filtered,
        test_legal_rep_id_cross_match_when_id_card_present,
        test_cert_holder_alias_flat_format,
        test_clean_value_basics,
        test_classify_image_by_filename_recognizes_common_materials,
        test_make_image_reading_batches_filename_only_mode,
        test_make_image_reading_batches_default_content_mode_still_forks,
    ]
    for test in tests:
        test()
        print(f"  ok  {test.__name__}")
    print(f"\n通过 {len(tests)} / {len(tests)} 个回归用例。")


if __name__ == "__main__":
    main()
