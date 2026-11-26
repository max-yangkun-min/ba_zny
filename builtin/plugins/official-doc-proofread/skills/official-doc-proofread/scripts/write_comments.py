#!/usr/bin/env python3
"""Write anchored AI proofreading comments, preserving the original ZIP parts."""

import argparse
import copy
import io
import json
import os
from pathlib import Path
import re
import sys
import tempfile
import zipfile

try:
    from lxml import etree as ET
except ImportError:
    from xml.etree import ElementTree as ET

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
REL = "{http://schemas.openxmlformats.org/package/2006/relationships}"
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
XML_SPACE = "{http://www.w3.org/XML/1998/namespace}space"
CATEGORIES = ("错别字", "用词", "标点", "语病", "数字日期", "规范表述")
CONFIDENCES = ("高", "中", "低")
ET.register_namespace("w", W[1:-1])


def text_of(element):
    return "".join(
        n.text or "" if n.tag == W + "t" else "\t" if n.tag == W + "tab" else "\n"
        for n in element.iter()
        if n.tag in {W + "t", W + "tab", W + "br", W + "cr"}
    )


def paragraphs(root):
    return list(root.find(W + "body").iter(W + "p"))


class Package:
    def __init__(self, data):
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            self.infos = archive.infolist()
            self.parts = {i.filename: archive.read(i) for i in self.infos}
        self.root = ET.fromstring(self.parts["word/document.xml"])
        self.comments = (
            ET.fromstring(self.parts["word/comments.xml"])
            if "word/comments.xml" in self.parts
            else ET.Element(W + "comments")
        )

    def dump(self):
        self.parts["word/document.xml"] = ET.tostring(
            self.root, encoding="utf-8", xml_declaration=True
        )
        if len(self.comments) or "word/comments.xml" in self.parts:
            self.parts["word/comments.xml"] = ET.tostring(
                self.comments, encoding="utf-8", xml_declaration=True
            )
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w", zipfile.ZIP_DEFLATED) as archive:
            names = set()
            for info in self.infos:
                archive.writestr(info, self.parts[info.filename])
                names.add(info.filename)
            for name, content in self.parts.items():
                if name not in names:
                    archive.writestr(name, content)
        return output.getvalue()

    def remove_comments(self, ids):
        ids = set(ids)
        for comment in list(self.comments):
            if comment.get(W + "id") in ids:
                self.comments.remove(comment)
        for parent in self.root.iter():
            for node in list(parent):
                if (
                    node.tag
                    in {
                        W + "commentRangeStart",
                        W + "commentRangeEnd",
                        W + "commentReference",
                    }
                    and node.get(W + "id") in ids
                ):
                    parent.remove(node)

    def enable_comments(self):
        name = "word/_rels/document.xml.rels"
        root = (
            ET.fromstring(self.parts[name])
            if name in self.parts
            else ET.Element(REL + "Relationships")
        )
        kind = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments"
        if not any(n.get("Type") == kind for n in root):
            ids = {n.get("Id") for n in root}
            index = 1
            while f"rId{index}" in ids:
                index += 1
            ET.SubElement(
                root,
                REL + "Relationship",
                Id=f"rId{index}",
                Type=kind,
                Target="comments.xml",
            )
        self.parts[name] = ET.tostring(root, encoding="utf-8", xml_declaration=True)
        root = ET.fromstring(self.parts["[Content_Types].xml"])
        if not any(n.get("PartName") == "/word/comments.xml" for n in root):
            ET.SubElement(
                root,
                CT + "Override",
                PartName="/word/comments.xml",
                ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
            )
        self.parts["[Content_Types].xml"] = ET.tostring(
            root, encoding="utf-8", xml_declaration=True
        )


def split_at(paragraph, offset):
    """Split a text run at a code-point offset, cloning only its run properties."""
    cursor = 0
    parents = {child: parent for parent in paragraph.iter() for child in parent}
    for run in list(paragraph.iter(W + "r")):
        length = len(text_of(run))
        if cursor < offset < cursor + length:
            cut = offset - cursor
            right = ET.Element(W + "r", dict(run.attrib))
            properties = run.find(W + "rPr")
            if properties is not None:
                right.append(copy.deepcopy(properties))
            consumed = 0
            for child in list(run):
                if child.tag == W + "rPr":
                    continue
                size = len(text_of(child))
                if consumed >= cut:
                    run.remove(child)
                    right.append(child)
                elif consumed + size > cut:
                    if child.tag != W + "t":
                        raise ValueError("该处包含复杂文字结构，请缩小原文范围后重试")
                    clone = copy.deepcopy(child)
                    clone.text = (child.text or "")[cut - consumed :]
                    child.text = (child.text or "")[: cut - consumed]
                    child.set(XML_SPACE, "preserve")
                    clone.set(XML_SPACE, "preserve")
                    right.append(clone)
                consumed += size
            parent = parents[run]
            parent.insert(list(parent).index(run) + 1, right)
            return
        cursor += length


def anchor(paragraph, start, end, key):
    split_at(paragraph, end)
    split_at(paragraph, start)
    cursor = 0
    first = last = None
    for run in paragraph.iter(W + "r"):
        length = len(text_of(run))
        if length and cursor >= start and cursor + length <= end:
            first = run if first is None else first
            last = run
        cursor += length
    if first is None:
        raise ValueError("原文无法锚定，请重新读取正文")
    parents = {child: parent for parent in paragraph.iter() for child in parent}
    # Markers can be inside hyperlinks; keep their runs in their original container.
    parent = parents[first]
    node = ET.Element(W + "commentRangeStart", {W + "id": key})
    parent.insert(list(parent).index(first), node)
    parent = parents[last]
    index = list(parent).index(last) + 1
    parent.insert(index, ET.Element(W + "commentRangeEnd", {W + "id": key}))
    ref = ET.Element(W + "r")
    ET.SubElement(ref, W + "commentReference", {W + "id": key})
    parent.insert(index + 1, ref)


def replace_range(paragraph, start, end, replacement):
    """Distribute replacement across affected runs, retaining each run's properties."""
    tokens = []
    cursor = 0
    for node in paragraph.iter():
        if node.tag not in {W + "t", W + "tab", W + "br", W + "cr"}:
            continue
        value = text_of(node)
        if cursor < end and cursor + len(value) > start:
            tokens.append(
                (node, value, max(0, start - cursor), min(len(value), end - cursor))
            )
        cursor += len(value)
    if not tokens:
        raise ValueError("建议对应的原文已变化，请重新打开文件")
    remaining = replacement
    for index, (node, value, left, right) in enumerate(tokens):
        count = (
            len(remaining)
            if index == len(tokens) - 1
            else min(right - left, len(remaining))
        )
        piece, remaining = remaining[:count], remaining[count:]
        node.tag = W + "t"
        node.text = value[:left] + piece + value[right:]
        node.set(XML_SPACE, "preserve")


def write_findings(data, findings):
    if not isinstance(findings, list):
        raise ValueError("校对结果必须是数组")
    package = Package(data)
    package.remove_comments(
        c.get(W + "id") for c in package.comments if c.get(W + "author") == "AI校对"
    )
    nodes = paragraphs(package.root)
    errors = []
    next_id = (
        max(
            (
                int(c.get(W + "id"))
                for c in package.comments
                if (c.get(W + "id") or "").isdigit()
            ),
            default=-1,
        )
        + 1
    )
    written = 0
    for index, item in enumerate(findings):
        try:
            if not isinstance(item, dict):
                raise ValueError("条目必须是对象")
            number = item.get("paragraph")
            occurrence = item.get("occurrence", 1)
            if type(number) is not int or not 0 <= number < len(nodes):
                raise ValueError("正文段落序号无效")
            if type(occurrence) is not int or occurrence < 1:
                raise ValueError("原文出现次数必须是正整数")
            original = item.get("original")
            if not isinstance(original, str) or not original:
                raise ValueError("原文必须是非空文字")
            if (
                not isinstance(item.get("suggestion"), str)
                or not isinstance(item.get("reason"), str)
                or not item["reason"].strip()
            ):
                raise ValueError("建议必须是文字，原因不能为空")
            if (
                item.get("category") not in CATEGORIES
                or item.get("confidence") not in CONFIDENCES
            ):
                raise ValueError("类别或可信度无效")
            if any(c in item["suggestion"] for c in "\r\n") or any(
                c in item["reason"] for c in "\r\n"
            ):
                raise ValueError("建议和原因须为单行文字")
            # The separator is reserved by the wire format.
            if re.search(r"[；;﹔]\s*原因\s*[:：]", item["suggestion"]):
                raise ValueError("建议含有批注分隔文字，请调整建议范围")
            if any(
                not (
                    ord(c) in (9, 10, 13)
                    or 0x20 <= ord(c) <= 0xD7FF
                    or 0xE000 <= ord(c) <= 0xFFFD
                    or 0x10000 <= ord(c) <= 0x10FFFF
                )
                for c in item["suggestion"] + item["reason"]
            ):
                raise ValueError("建议或原因包含无法写入 Word 的字符")
            paragraph = nodes[number]
            text = text_of(paragraph)
            start = -1
            for _ in range(occurrence):
                start = text.find(original, start + 1)
                if start < 0:
                    raise ValueError("未找到指定次数的原文，请重新读取正文并核对")
            key = str(next_id)
            anchor(paragraph, start, start + len(original), key)
            comment = ET.SubElement(
                package.comments, W + "comment", {W + "id": key, W + "author": "AI校对"}
            )
            p = ET.SubElement(comment, W + "p")
            run = ET.SubElement(p, W + "r")
            ET.SubElement(
                run, W + "t"
            ).text = f"[{item['confidence']}][{item['category']}] 建议：{item['suggestion']}；原因：{item['reason']}"
            next_id += 1
            written += 1
        except ValueError as exc:
            errors.append({"index": index, "error": str(exc)})
    if written:
        package.enable_comments()
    return package.dump(), {"written": written, "errors": errors}


def atomic_write(path, data):
    path = Path(path)
    descriptor, temporary = tempfile.mkstemp(
        prefix="." + path.name + ".", suffix=".tmp", dir=path.parent
    )
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, path.stat().st_mode & 0o777)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def main():
    parser = argparse.ArgumentParser(description="读取正文或写入公文校对批注")
    parser.add_argument("--dump", metavar="DOCX")
    parser.add_argument("docx", nargs="?")
    parser.add_argument("findings", nargs="?")
    args = parser.parse_args()
    try:
        if args.dump:
            package = Package(Path(args.dump).read_bytes())
            for index, paragraph in enumerate(paragraphs(package.root)):
                print(
                    json.dumps(
                        {"paragraph": index, "text": text_of(paragraph)},
                        ensure_ascii=False,
                    )
                )
            return 0
        if not args.docx or not args.findings:
            parser.error("请提供 Word 文件和校对结果文件")
        path = Path(args.docx)
        data, report = write_findings(
            path.read_bytes(),
            json.loads(Path(args.findings).read_text(encoding="utf-8")),
        )
        atomic_write(path, data)
        print(json.dumps(report, ensure_ascii=False))
        return 1 if report["errors"] else 0
    except Exception:
        print(
            json.dumps(
                {
                    "error": "无法处理文件，请检查文件是否为有效的 Word 文档、结果是否为有效的校对数组及文件是否可写"
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        return 2


if __name__ == "__main__":
    sys.exit(main())
