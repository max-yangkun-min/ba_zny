"""公文校对 stdio MCP 服务：仅使用宿主签发的文件授权。"""

import base64
from copy import deepcopy
from difflib import SequenceMatcher
import importlib.util
import json
import re
import sys
import uuid
from collections import Counter, OrderedDict
from pathlib import Path
from urllib.request import Request, urlopen

try:
    from docx import Document
except ImportError:
    Document = None

_spec = importlib.util.spec_from_file_location(
    "proofread_comments",
    Path(__file__).parent / "skills/official-doc-proofread/scripts/write_comments.py",
)
ops = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(ops)
ET, W = ops.ET, ops.W
text_of, paragraphs = ops.text_of, ops.paragraphs
URI = "ui://docx-demo/editor"
MIME = "text/html;profile=mcp-app"
FILES = "cn.com.bladeai.agent/files"
DOCUMENTS = OrderedDict()
EXPIRED = "编辑内容已过期，请重新打开文件"


class BusinessError(ValueError):
    pass


def parse_comment(body):
    bracket = r"[\[［【(（]\s*{}\s*[\]］】)）]"
    confidence = bracket.format(r"(高|中|低)(?:可信度|置信度)?")
    category = bracket.format("(" + "|".join(ops.CATEGORIES) + ")")
    match = re.fullmatch(
        r"\s*"
        + confidence
        + r"\s*(?:"
        + category
        + r"\s*)?[:：]?\s*建议\s*[:：]\s*(.*?)\s*[；;﹔]\s*原因\s*[:：]\s*(.*)\s*",
        body,
        re.S,
    )
    if not match:
        return None
    suggestion = match[3]
    return {
        "confidence": match[1],
        "category": match[2] or "用词",
        "suggestion": suggestion,
        "reason": match[4].strip(),
        "action": "check"
        if suggestion == "—"
        else "delete"
        if not suggestion
        else "replace",
    }


def comment_ranges(paragraph):
    offset, starts, ranges = 0, {}, {}
    for node in paragraph.iter():
        key = node.get(W + "id")
        if node.tag == W + "commentRangeStart":
            starts[key] = offset
        elif node.tag == W + "commentRangeEnd" and key in starts:
            ranges[key] = (starts.pop(key), offset)
        elif node.tag in {W + "t", W + "tab", W + "br", W + "cr"}:
            offset += len(text_of(node))
    return ranges


def read_document(data):
    package = ops.Package(data)
    comments = {}
    for comment in package.comments:
        parsed = parse_comment(text_of(comment))
        if comment.get(W + "author") == "AI校对" and parsed:
            comments[comment.get(W + "id")] = parsed
    result = []
    for index, paragraph in enumerate(paragraphs(package.root)):
        text = text_of(paragraph)
        findings = []
        for key, (start, end) in comment_ranges(paragraph).items():
            if key in comments and end > start:
                findings.append(
                    {
                        "id": "c" + key,
                        "paragraph": index,
                        "start": start,
                        "end": end,
                        "original": text[start:end],
                        **comments[key],
                    }
                )
        style = paragraph.find(W + "pPr/" + W + "pStyle")
        heading = (
            re.fullmatch(r"Heading([1-9])", style.get(W + "val", ""), re.I)
            if style is not None
            else None
        )
        result.append(
            {
                "text": text,
                "heading": int(heading[1]) if heading else 0,
                "findings": findings,
            }
        )
    return result


def snapshot(key):
    state = DOCUMENTS[key]
    parsed = read_document(state["data"])
    findings = [finding for p in parsed for finding in p["findings"]]
    return {
        "document_id": key,
        "dirty": state["dirty"],
        "paragraphs": parsed,
        "summary": {
            "total": len(findings),
            "confidence": dict(Counter(f["confidence"] for f in findings)),
            "category": dict(Counter(f["category"] for f in findings)),
        },
    }


def resolve_document(data, accept, ignore):
    if (
        not isinstance(accept, list)
        or not isinstance(ignore, list)
        or any(not isinstance(i, str) for i in accept + ignore)
    ):
        raise BusinessError("请选择有效的校对建议")
    if len(set(accept + ignore)) != len(accept + ignore):
        raise BusinessError("同一条建议只能处理一次")
    parsed = read_document(data)
    findings = {f["id"]: f for p in parsed for f in p["findings"]}
    if any(key not in findings for key in accept + ignore):
        raise BusinessError("校对建议已变化，请重新打开文件")
    selected = [findings[key] for key in accept]
    if selected and Document is None:
        raise BusinessError("当前环境仅支持查看和忽略建议，请安装文档编辑组件后再采纳")
    if any(f["action"] == "check" for f in selected):
        raise BusinessError("这条建议需要人工核实，可以忽略或直接编辑正文")
    selected.sort(key=lambda f: (f["paragraph"], f["start"]), reverse=True)
    for first, second in zip(selected, selected[1:]):
        if first["paragraph"] == second["paragraph"] and second["end"] > first["start"]:
            raise BusinessError("所选建议范围重叠，请逐条处理")
    if not accept and not ignore:
        return data
    package = ops.Package(data)
    nodes = paragraphs(package.root)
    removed = set(accept + ignore)
    for finding in selected:
        ops.replace_range(
            nodes[finding["paragraph"]],
            finding["start"],
            finding["end"],
            finding["suggestion"],
        )
    package.remove_comments(key[1:] for key in removed)
    return package.dump()


def write_document(data, edits):
    package = ops.Package(data)
    nodes = paragraphs(package.root)
    if not isinstance(edits, list) or len(nodes) != len(edits):
        raise BusinessError("段落数量已变化，请重新打开文件")
    if any(
        not isinstance(e, dict) or not isinstance(e.get("text"), str) for e in edits
    ):
        raise BusinessError("段落内容必须是文字")
    changed = [(p, e["text"]) for p, e in zip(nodes, edits) if text_of(p) != e["text"]]
    if changed and Document is None:
        raise BusinessError("当前环境仅支持查看和忽略建议，请安装文档编辑组件后再编辑")
    if not changed:
        return data
    suggestions = {
        comment.get(W + "id") for comment in package.comments
        if comment.get(W + "author") == "AI校对" and parse_comment(text_of(comment))
    }
    invalid = set()
    for paragraph, value in changed:
        original = text_of(paragraph)
        changes = SequenceMatcher(None, original, value, autojunk=False).get_opcodes()
        # Keep human ranges and AI suggestions outside the edited text.
        before = comment_ranges(paragraph)
        for key in suggestions.intersection(before):
            start, end = before[key]
            if any(kind != "equal" and left < end and right > start for kind, left, right, _, _ in changes):
                invalid.add(key)
        for kind, left, right, begin, end in reversed(changes):
            if kind == "equal":
                continue
            replacement = value[begin:end]
            if left != right:
                ops.replace_range(paragraph, left, right, replacement)
            else:
                insert_text(paragraph, left, replacement)
        normalize_breaks(paragraph)
        after = comment_ranges(paragraph)
        for key in suggestions.intersection(before).difference(invalid):
            left, right = before[key]
            if key not in after or value[slice(*after[key])] != original[left:right]:
                invalid.add(key)
    package.remove_comments(invalid)
    return package.dump()


def insert_text(paragraph, offset, value):
    cursor = 0
    parents = {child: parent for parent in paragraph.iter() for child in parent}
    # At a range boundary the adjacent text run can still be inside the comment.
    # Insert a sibling run after ending ranges, or before ranges starting here.
    boundary = None
    style = None
    for node in paragraph.iter():
        if cursor > offset:
            break
        if node.tag == W + "r" and text_of(node):
            style = node.find(W + "rPr")
        elif cursor == offset and node.tag == W + "commentRangeEnd":
            boundary = (node, 1)
        elif cursor == offset and node.tag == W + "commentRangeStart" and boundary is None:
            boundary = (node, 0)
        if node.tag in {W + "t", W + "tab", W + "br", W + "cr"}:
            cursor += len(text_of(node))
    if boundary:
        marker, side = boundary
        parent = parents[marker]
        run = ET.Element(W + "r")
        if style is not None:
            run.append(deepcopy(style))
        ET.SubElement(run, W + "t", {ops.XML_SPACE: "preserve"}).text = value
        parent.insert(list(parent).index(marker) + side, run)
        return

    cursor = 0
    for node in paragraph.iter():
        if node.tag not in {W + "t", W + "tab", W + "br", W + "cr"}:
            continue
        text = text_of(node)
        if cursor <= offset <= cursor + len(text):
            cut = offset - cursor
            if node.tag == W + "t":
                node.text = text[:cut] + value + text[cut:]
                node.set(ops.XML_SPACE, "preserve")
            else:
                parent = parents[node]
                new = ET.Element(W + "t", {ops.XML_SPACE: "preserve"})
                new.text = value
                parent.insert(list(parent).index(node) + (1 if cut else 0), new)
            return
        cursor += len(text)
    run = ET.SubElement(paragraph, W + "r")
    ET.SubElement(run, W + "t", {ops.XML_SPACE: "preserve"}).text = value


def normalize_breaks(paragraph):
    for parent in list(paragraph.iter()):
        for node in list(parent):
            if node.tag != W + "t" or not re.search(r"[\n\t]", node.text or ""):
                continue
            index = list(parent).index(node)
            for part in re.split(r"([\n\t])", node.text or ""):
                new = ET.Element(
                    W + ("br" if part == "\n" else "tab" if part == "\t" else "t")
                )
                if new.tag == W + "t":
                    new.text = part
                    new.set(ops.XML_SPACE, "preserve")
                parent.insert(index, new)
                index += 1
            parent.remove(node)


def transfer(grant, data=None):
    request = Request(
        grant["url"],
        data=data,
        method="GET" if data is None else "PUT",
        headers={
            "Authorization": "Bearer " + grant["token"],
            "Content-Type": "application/octet-stream",
        },
    )
    with urlopen(request, timeout=30) as response:
        return response.read()


def tool_result(value):
    return {
        "content": [{"type": "text", "text": json.dumps(value, ensure_ascii=False)}],
        "structuredContent": value,
    }


def editor_snapshot(key):
    state = DOCUMENTS[key]
    value = snapshot(key)
    state["preview"] = state["data"]
    value["preview"] = {
        "data": base64.b64encode(state["data"][:256 * 1024]).decode("ascii"),
        "size": len(state["data"]),
    }
    return value


TOOLS = [
    {
        "name": "preview_document",
        "description": "读取当前 Word 版式预览的分块内容",
        "inputSchema": {
            "type": "object",
            "properties": {
                "document_id": {"type": "string"},
                "offset": {"type": "integer", "minimum": 0},
                "paragraphs": {"type": "array", "items": {"type": "object"}},
            },
            "required": ["document_id"],
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "load_document",
        "description": "读取打开的 Word 文件及校对建议",
        "inputSchema": {"type": "object", "properties": {}},
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "resolve_findings",
        "description": "采纳或忽略选中的校对建议，等待保存",
        "inputSchema": {
            "type": "object",
            "properties": {
                "document_id": {"type": "string"},
                "accept": {"type": "array", "items": {"type": "string"}},
                "ignore": {"type": "array", "items": {"type": "string"}},
            },
            "required": ["document_id", "accept", "ignore"],
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "save_document",
        "description": "保存已处理的校对建议和手动编辑的正文",
        "inputSchema": {
            "type": "object",
            "properties": {
                "document_id": {"type": "string"},
                "accept": {"type": "array", "items": {"type": "string"}},
                "ignore": {"type": "array", "items": {"type": "string"}},
                "include_preview": {"type": "boolean"},
                "paragraphs": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"text": {"type": "string"}},
                        "required": ["text"],
                    },
                },
            },
            "required": ["document_id", "paragraphs"],
        },
        "_meta": {"ui": {"visibility": ["app"]}},
    },
]


def handle(method, params):
    if method == "initialize":
        return {
            "protocolVersion": params.get("protocolVersion", "2025-06-18"),
            "capabilities": {"tools": {}, "resources": {}},
            "serverInfo": {"name": "official-doc-proofread", "version": "0.1.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "resources/list":
        return {"resources": [{"uri": URI, "name": "公文校对", "mimeType": MIME}]}
    if method == "resources/read" and params.get("uri") == URI:
        return {
            "contents": [
                {
                    "uri": URI,
                    "mimeType": MIME,
                    "_meta": {"ui": {"waitForInitialSize": True}},
                    "text": Path(__file__)
                    .with_name("editor.html")
                    .read_text(encoding="utf-8"),
                }
            ]
        }
    if method != "tools/call":
        raise KeyError(method)
    try:
        grants = params.get("_meta", {}).get(FILES, {})
        args = params.get("arguments", {})
        name = params["name"]
        if name == "load_document":
            data = transfer(grants["read"][0])
            read_document(data)  # Do not cache malformed documents.
            key = uuid.uuid4().hex
            DOCUMENTS[key] = {"data": data, "dirty": False}
            while len(DOCUMENTS) > 16:
                DOCUMENTS.popitem(last=False)
            return tool_result(editor_snapshot(key))
        if name not in {"resolve_findings", "save_document", "preview_document"}:
            raise BusinessError("未知的文档操作")
        key = args.get("document_id")
        if key not in DOCUMENTS:
            raise BusinessError(EXPIRED)
        state = DOCUMENTS[key]
        if name == "preview_document":
            offset = args.get("offset", 0)
            if not isinstance(offset, int) or offset < 0:
                raise BusinessError("预览位置无效")
            if offset == 0:
                state["preview"] = write_document(state["data"], args.get("paragraphs"))
            data = state.get("preview")
            if data is None or offset >= len(data):
                raise BusinessError("预览已变化，请重新打开")
            return tool_result(
                {
                    "data": base64.b64encode(data[offset : offset + 256 * 1024]).decode(
                        "ascii"
                    ),
                    "size": len(data),
                }
            )
        if name == "resolve_findings":
            data = resolve_document(
                state["data"], args.get("accept", []), args.get("ignore", [])
            )
            if data != state["data"]:
                state.update(data=data, dirty=True)
            return tool_result(editor_snapshot(key))
        data = resolve_document(state["data"], args.get("accept", []), args.get("ignore", []))
        data = write_document(data, args.get("paragraphs"))
        transfer(grants["write"], data)
        state.update(data=data, dirty=False, preview=data)
        result = {"saved": True, "document": snapshot(key)}
        if args.get("include_preview", True):
            result["preview"] = {"data": base64.b64encode(data[:256 * 1024]).decode("ascii"), "size": len(data)}
        return tool_result(result)
    except Exception as exc:
        # Never expose URLs, bearer tokens, paths or raw parser/network errors.
        message = (
            str(exc)
            if isinstance(exc, BusinessError)
            else "文档操作失败，请重新打开文件后重试"
        )
        return {"isError": True, "content": [{"type": "text", "text": message}]}


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
            if not isinstance(message, dict):
                raise ValueError
            if "id" not in message:
                continue
            try:
                result = handle(message["method"], message.get("params") or {})
                output = {"jsonrpc": "2.0", "id": message["id"], "result": result}
            except KeyError:
                output = {
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "error": {"code": -32601, "message": "不支持该操作"},
                }
        except (ValueError, TypeError, AttributeError):
            output = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": "请求格式有误"},
            }
        print(json.dumps(output, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
