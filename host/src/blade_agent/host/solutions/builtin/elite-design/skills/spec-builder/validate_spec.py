#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
ProductSpec 自洽校验器 —— 产出原型后自查一遍，杜绝"悬空引用"。

用法（在会话工作区里跑）：
    python3 .agents/skills/spec-builder/validate_spec.py
    # 或显式指定 product-spec 目录：
    python3 <本脚本> path/to/product-spec

它读 product-spec/spec.json + product-spec/screens/*.html，检查：
  · 所有 id 引用（screenId / anchorId / moduleId / concernId / entityId / assumptionId）都指向真实存在的对象
  · 无重复 id、无孤儿屏（module.screens[] 与 screen.moduleId 对得上）
  · 每个 screen.file 真的写了对应 html，且里面含 spec 声明的每个 data-anchor
  · html 里每个 data-goto 的目标都是真实 screenId
外加若干"契约软提醒"（concern 无屏承载 / 未被演示突出、emoji、跨页 href="#" 等）。

退出码：有 ERROR → 1；只有 WARN 或全过 → 0。ERROR 必须清零后再交付。
"""
import sys
import os
import re
import json

ERRORS: list[str] = []
WARNS: list[str] = []


def err(msg: str) -> None:
    ERRORS.append(msg)


def warn(msg: str) -> None:
    WARNS.append(msg)


def find_spec_dir(argv: list[str]) -> str:
    if len(argv) > 1:
        return argv[1]
    for cand in ("product-spec", "./product-spec", "."):
        if os.path.isfile(os.path.join(cand, "spec.json")):
            return cand
    return "product-spec"


def dup_ids(items, kind: str) -> set:
    """收集一个集合的 id，报告重复。返回去重后的 id 集合。"""
    seen, ids = set(), set()
    for it in items:
        i = it.get("id")
        if i is None:
            err(f"{kind} 里有一项缺少 id：{json.dumps(it, ensure_ascii=False)[:80]}")
            continue
        if i in seen:
            err(f"{kind} 出现重复 id：{i!r}")
        seen.add(i)
        ids.add(i)
    return ids


# 覆盖 BMP 外常见 emoji 区段（表情/符号/交通/杂项/补充符号），用于软提醒。
EMOJI_RE = re.compile(
    "[\U0001F300-\U0001FAFF\U00002600-\U000027BF\U0001F1E6-\U0001F1FF←-⇿⬀-⯿]"
)


def main() -> int:
    spec_dir = find_spec_dir(sys.argv)
    spec_path = os.path.join(spec_dir, "spec.json")
    if not os.path.isfile(spec_path):
        print(f"✗ 找不到 {spec_path}——请先产出 product-spec/spec.json 再校验。")
        return 1
    try:
        with open(spec_path, encoding="utf-8") as f:
            spec = json.load(f)
    except json.JSONDecodeError as e:
        print(f"✗ spec.json 不是合法 JSON：{e}")
        return 1

    screens = spec.get("screens") or []
    modules = spec.get("modules") or []
    concerns = spec.get("concerns") or []
    assumptions = spec.get("assumptions") or []
    algorithms = spec.get("algorithms") or []
    stories = spec.get("userStories") or []
    tour = spec.get("moduleTour") or []
    dm = spec.get("dataModel") or {}
    entities = dm.get("entities") or []
    relations = dm.get("relations") or []

    if not screens:
        err("screens 为空——至少要有一屏。")

    # ---- id 全集（含重复检测） ----
    S = dup_ids(screens, "screens")
    M = dup_ids(modules, "modules")
    C = dup_ids(concerns, "concerns")
    A = dup_ids(assumptions, "assumptions")
    E = dup_ids(entities, "dataModel.entities")
    dup_ids(algorithms, "algorithms")

    # 每屏声明的锚点 + 全局锚点并集
    screen_anchors = {s.get("id"): set(s.get("anchors") or []) for s in screens}
    all_anchors = set().union(*screen_anchors.values()) if screen_anchors else set()

    def chk_screen(sid, where):
        if sid not in S:
            err(f"{where} 指向不存在的 screenId：{sid!r}")

    def chk_pair(sid, aid, where):
        """(screenId, anchorId) 成对引用：屏要在、锚点要属于该屏。"""
        chk_screen(sid, where)
        if sid in S and aid not in screen_anchors.get(sid, set()):
            err(f"{where} 的 anchorId {aid!r} 不在屏 {sid!r} 的 anchors 里")

    # ---- screens 自身 ----
    for s in screens:
        sid = s.get("id")
        if s.get("moduleId") not in M:
            err(f"screen {sid!r} 的 moduleId {s.get('moduleId')!r} 不存在")
        if not (s.get("anchors") or []):
            warn(f"screen {sid!r} 没有任何 anchor（演示将无处落点）")

    # ---- modules ----
    for m in modules:
        for sid in m.get("screens") or []:
            chk_screen(sid, f"module {m.get('id')!r}.screens")
    # 孤儿屏：module.screens[] 与 screen.moduleId 双向对账
    listed = set()
    for m in modules:
        listed.update(m.get("screens") or [])
    for s in screens:
        sid = s.get("id")
        if sid not in listed:
            warn(f"screen {sid!r} 未被任何 module.screens 收录（孤儿屏）")

    # ---- concerns ----
    for c in concerns:
        for sid in c.get("coveredByScreens") or []:
            chk_screen(sid, f"concern {c.get('id')!r}.coveredByScreens")
        for aid in c.get("anchors") or []:
            if aid not in all_anchors:
                err(f"concern {c.get('id')!r}.anchors 的 {aid!r} 不在任何屏的 anchors 里")
        if not (c.get("coveredByScreens") or []):
            warn(f"concern {c.get('id')!r} 没有任何屏承载（coveredByScreens 为空）")

    # ---- assumptions ----
    for a in assumptions:
        sid, aid = a.get("screenId"), a.get("anchorId")
        if aid is None:
            chk_screen(sid, f"assumption {a.get('id')!r}")
        else:
            chk_pair(sid, aid, f"assumption {a.get('id')!r}")

    # ---- moduleTour ----
    for i, t in enumerate(tour):
        chk_pair(t.get("screenId"), t.get("anchorId"), f"moduleTour[{i}]")
        aid = t.get("assumptionId")
        if aid is not None and aid not in A:
            err(f"moduleTour[{i}].assumptionId {aid!r} 不存在")

    # ---- userStories ----
    concern_hit = set()  # 被 story/tour 突出的 concern
    for st in stories:
        if st.get("concernId") is not None:
            if st["concernId"] not in C:
                err(f"userStory {st.get('id')!r}.concernId {st['concernId']!r} 不存在")
            else:
                concern_hit.add(st["concernId"])
        for j, step in enumerate(st.get("steps") or []):
            chk_pair(step.get("screenId"), step.get("anchorId"), f"userStory {st.get('id')!r}.steps[{j}]")
    for c in concerns:  # 每个 concern 应被至少一条 story 突出
        if c.get("id") not in concern_hit:
            warn(f"concern {c.get('id')!r} 未被任何 userStory 突出（concernId 未指向它）")

    # ---- dataModel & algorithms ----
    for r in relations:
        for end in ("from", "to"):
            if r.get(end) not in E:
                err(f"dataModel.relation 的 {end} {r.get(end)!r} 不是已知 entity")
    for alg in algorithms:
        for eid in alg.get("dependsOn") or []:
            if eid not in E:
                err(f"algorithm {alg.get('id')!r}.dependsOn 的 {eid!r} 不是已知 entity")

    # ---- HTML 契约：文件存在 + data-anchor 齐全 + data-goto 目标合法 ----
    for s in screens:
        sid = s.get("id")
        rel = s.get("file") or f"screens/{sid}.html"
        path = os.path.join(spec_dir, rel)
        if not os.path.isfile(path):
            err(f"screen {sid!r} 的 file {rel!r} 不存在——html 没写出来")
            continue
        with open(path, encoding="utf-8", errors="replace") as f:
            html = f.read()
        present = set(re.findall(r'data-anchor=["\']([^"\']+)["\']', html))
        for aid in screen_anchors.get(sid, set()):
            if aid not in present:
                err(f"{rel} 缺 data-anchor=\"{aid}\"（spec 里 {sid!r} 声明了它）")
        for goto in set(re.findall(r'data-goto=["\']([^"\']+)["\']', html)):
            if goto not in S:
                err(f"{rel} 的 data-goto=\"{goto}\" 指向不存在的 screenId")
        # 浏览器原生模态框会阻塞并卡死自动演示——禁用。只匹配"调用"形态，
        # 避免 .alert-panel / kpi-alert 这类类名误伤（要求紧跟左括号）。
        for call in re.findall(r"\b(?:window\.)?(alert|confirm|prompt)\s*\(", html):
            err(f"{rel} 里出现 {call}()——原生模态框会卡死演示，改用页内 DOM 弹层/toast")
            break
        # 软提醒：emoji / 跨页 href="#..."
        if EMOJI_RE.search(html):
            warn(f"{rel} 疑似含 emoji——图标请改用内联 SVG")
        if re.search(r'href=["\']#[^"\']+["\'][^>]*data-goto', html):
            warn(f"{rel} 同一元素既有 href=\"#...\" 又有 data-goto，检查是否混淆了同页/跨页")

    # ---- 报告 ----
    for m in WARNS:
        print(f"⚠ WARN  {m}")
    for m in ERRORS:
        print(f"✗ ERROR {m}")
    print("─" * 48)
    if ERRORS:
        print(f"✗ 未通过：{len(ERRORS)} 个 ERROR，{len(WARNS)} 个 WARN。修掉全部 ERROR 再交付。")
        return 1
    if WARNS:
        print(f"✓ 引用自洽（无 ERROR）；{len(WARNS)} 个 WARN 建议顺手处理。")
    else:
        print("✓ 全部通过：引用自洽、html 契约齐全。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
