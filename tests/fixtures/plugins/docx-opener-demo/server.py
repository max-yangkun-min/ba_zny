"""Offline stdio MCP fixture; Word package parts remain unchanged unless edited."""

import io
import json
import re
import sys
import uuid
import zipfile
from collections import OrderedDict
from pathlib import Path
from urllib.request import Request, urlopen
from xml.etree import ElementTree as ET

try:
    from docx import Document
    from lxml import etree as ET
except ImportError:
    Document = None

URI = "ui://docx-demo/editor"
MIME = "text/html;profile=mcp-app"
FILES = "cn.com.bladeai.agent/files"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
ET.register_namespace("w", W[1:-1])
DOCUMENTS = OrderedDict()


def text_of(element):
    return "".join(
        node.text or ""
        if node.tag == W + "t"
        else "\t"
        if node.tag == W + "tab"
        else "\n"
        for node in element.iter()
        if node.tag in {W + "t", W + "tab", W + "br", W + "cr"}
    )


def paragraphs(root):
    return list(root.find(W + "body").iter(W + "p"))


def document_root(data, archive):
    # python-docx/lxml retains namespace declarations used by modern Word parts.
    # The offline fallback supports the fixture's simple paragraph-only documents.
    return (
        Document(io.BytesIO(data)).element
        if Document
        else ET.fromstring(archive.read("word/document.xml"))
    )


def read_document(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        root = document_root(data, archive)
        comments = {}
        if "word/comments.xml" in archive.namelist():
            for comment in ET.fromstring(archive.read("word/comments.xml")):
                body = text_of(comment)
                match = re.fullmatch(
                    r"^\s*[\[【(（]?\s*(高|中|低)(?:可信度|置信度)?\s*[\]】)）]?\s*[:：]?\s*建议[:：]\s*(.*?)\s*[；;]\s*原因[:：]\s*(.*)", body, re.S
                )
                if comment.get(W + "author") == "AI校对" and match:
                    comments[comment.get(W + "id")] = {
                        "confidence": match[1],
                        "suggestion": match[2],
                        "reason": match[3],
                    }
        result = []
        active = {}
        for paragraph in paragraphs(root):
            text = text_of(paragraph)
            findings = []
            offset = 0
            # A Word comment can span several runs or paragraphs.
            for key in active:
                active[key] = 0
            ranges = []
            for node in paragraph.iter():
                key = node.get(W + "id")
                if node.tag == W + "commentRangeStart":
                    active[key] = offset
                elif node.tag == W + "commentRangeEnd":
                    if key in active:
                        ranges.append((key, active.pop(key), offset))
                elif node.tag == W + "t":
                    offset += len(node.text or "")
                elif node.tag in {W + "tab", W + "br", W + "cr"}:
                    offset += 1
            ranges.extend((key, start, offset) for key, start in active.items())
            for key, start, end in ranges:
                if key in comments and end > start:
                    findings.append(
                        {
                            "start": start,
                            "end": end,
                            "original": text[start:end],
                            **comments[key],
                        }
                    )
            style = paragraph.find(W + "pPr/" + W + "pStyle")
            style_id = style.get(W + "val", "") if style is not None else ""
            heading = re.fullmatch(r"Heading([1-9])", style_id, re.I)
            result.append(
                {
                    "text": text,
                    "heading": int(heading[1]) if heading else 0,
                    "findings": findings,
                }
            )
        return result


def write_document(data, edits):
    """Only replace edited paragraph text; untouched XML and all other ZIP parts survive."""
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        root = document_root(data, archive)
        nodes = paragraphs(root)
        if len(nodes) != len(edits):
            raise ValueError("段落数量已变化，请重新打开文件")
        changed = False
        for paragraph, edit in zip(nodes, edits, strict=True):
            value = edit["text"]
            if not isinstance(value, str):
                raise ValueError("段落内容必须是文字")
            if value == text_of(paragraph):
                continue
            changed = True
            # Keep paragraph properties and first run formatting. Editing a paragraph
            # removes its anchors; comments on every untouched paragraph remain intact.
            first_run = paragraph.find(W + "r")
            properties = first_run.find(W + "rPr") if first_run is not None else None
            for child in list(paragraph):
                if child.tag != W + "pPr":
                    paragraph.remove(child)
            run = ET.SubElement(paragraph, W + "r")
            if properties is not None:
                run.append(properties)
            node = ET.SubElement(run, W + "t")
            node.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
            node.text = value
        if not changed:
            return data
        output = io.BytesIO()
        with zipfile.ZipFile(output, "w") as target:
            for info in archive.infolist():
                content = archive.read(info.filename)
                if info.filename == "word/document.xml":
                    content = ET.tostring(root, encoding="utf-8", xml_declaration=True)
                target.writestr(info, content)
        return output.getvalue()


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


TOOLS = [
    {
        "name": "load_document",
        "description": "读取打开的 Word 文件及校对批注",
        "inputSchema": {"type": "object", "properties": {}},
        "_meta": {"ui": {"visibility": ["app"]}},
    },
    {
        "name": "save_document",
        "description": "保存修改后的 Word 段落",
        "inputSchema": {
            "type": "object",
            "properties": {
                "document_id": {"type": "string"},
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
            "serverInfo": {"name": "docx-opener-demo", "version": "0.1.0"},
        }
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method == "resources/list":
        return {"resources": [{"uri": URI, "name": "公文校对演示", "mimeType": MIME}]}
    if method == "resources/read" and params.get("uri") == URI:
        return {
            "contents": [
                {
                    "uri": URI,
                    "mimeType": MIME,
                    "text": Path(__file__).with_name("editor.html").read_text(),
                }
            ]
        }
    if method == "tools/call":
        try:
            grants = params.get("_meta", {}).get(FILES, {})
            args = params.get("arguments", {})
            if params["name"] == "load_document":
                data = transfer(grants["read"][0])
                parsed = read_document(data)
                key = uuid.uuid4().hex
                DOCUMENTS[key] = data
                while len(DOCUMENTS) > 16:
                    DOCUMENTS.popitem(last=False)
                return tool_result({"document_id": key, "paragraphs": parsed})
            if params["name"] == "save_document":
                key = args["document_id"]
                if key not in DOCUMENTS:
                    raise ValueError("编辑内容已过期，请重新打开文件")
                data = write_document(DOCUMENTS[key], args["paragraphs"])
                transfer(grants["write"], data)
                DOCUMENTS[key] = data
                return tool_result({"saved": True})
            raise ValueError("未知的文档操作")
        except Exception:
            # Do not return HTTP exceptions: their URLs contain one-shot grants.
            return {
                "isError": True,
                "content": [
                    {"type": "text", "text": "文档操作失败，请重新打开文件后重试"}
                ],
            }
    raise KeyError(method)


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
            if "id" not in message:
                continue
            try:
                result = handle(message["method"], message.get("params") or {})
                output = {"jsonrpc": "2.0", "id": message["id"], "result": result}
            except KeyError:
                output = {
                    "jsonrpc": "2.0",
                    "id": message["id"],
                    "error": {"code": -32601, "message": "method not found"},
                }
        except (ValueError, TypeError):
            output = {
                "jsonrpc": "2.0",
                "id": None,
                "error": {"code": -32700, "message": "parse error"},
            }
        print(json.dumps(output, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
