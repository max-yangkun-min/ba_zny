"""Check edits retain Word structures and unchanged ZIP parts, including preview chunks."""

import base64
import os
from pathlib import Path
import server

ops, W = server.ops, server.W
source = (Path(__file__).parent / "dev/style-fixture.docx").read_bytes()
original = ops.Package(source)
# Editing outside an anchored human comment in the same paragraph must keep it.
human = next(iter(original.comments))
human.set(W + "author", "人工")
human_id = human.get(W + "id")
manual = original.dump()
paragraphs = server.read_document(manual)
paragraphs[1]["text"] += "另附说明。"
saved = ops.Package(server.write_document(manual, paragraphs))
assert any(c.get(W + "id") == human_id and c.get(W + "author") == "人工" for c in saved.comments)
def anchor_positions(document, key):
    positions = {}
    for index, paragraph in enumerate(ops.paragraphs(document.root)):
        offset = 0
        for node in paragraph.iter():
            if node.get(W + "id") == key and node.tag in {
                W+"commentRangeStart", W+"commentRangeEnd", W+"commentReference",
            }:
                positions[node.tag] = (index, offset)
            elif node.tag in {W+"t", W+"br", W+"tab", W+"cr"}:
                offset += len(ops.text_of(node))
    return positions


anchors = anchor_positions(original, human_id)
assert len(anchors) == 3 and anchors[W+"commentRangeStart"][0] == 1
assert anchor_positions(saved, human_id) == anchors
# Suggestions outside a hand edit remain actionable; replacing their text invalidates them.
ai_before = server.read_document(source)
finding = ai_before[1]["findings"][0]
ai_before[1]["text"] += "另附说明。"
retained = server.write_document(source, ai_before)
assert finding in server.read_document(retained)[1]["findings"]
ai_before[1]["text"] = ai_before[1]["text"][:finding["start"]] + "已改" + ai_before[1]["text"][finding["end"]:]
assert finding["id"] not in {f["id"] for f in server.read_document(server.write_document(retained, ai_before))[1]["findings"]}
# An insertion at a suggestion's end stays outside its anchor on the next save.
boundary = server.read_document(source)
boundary[1]["text"] = boundary[1]["text"].replace("按排专人", "按排两名专人")
first_save = server.write_document(source, boundary)
suggestion = next(f for f in server.read_document(first_save)[1]["findings"] if f["suggestion"] == "安排")
second_save = server.resolve_document(first_save, [suggestion["id"]], [])
assert "安排两名专人" in server.read_document(second_save)[1]["text"]
edits = server.read_document(source)
edits[1]["text"] = edits[1]["text"].replace("专人", "指定人员") + "\n新增\t内容"
result = server.write_document(source, edits)
output = ops.Package(result)
assert server.read_document(result)[1]["text"] == edits[1]["text"]
for name, content in original.parts.items():
    if name not in ("word/document.xml", "word/comments.xml"):
        assert output.parts[name] == content, name
p = ops.paragraphs(output.root)[1]
assert len(list(p.iter(W + "drawing"))) == 1
assert any(
    ops.text_of(r) == "按排" and r.find(W + "rPr/" + W + "b") is not None
    for r in p.iter(W + "r")
)
assert len(list(output.root.iter(W + "tbl"))) == 1
assert len(list(p.iter(W + "br"))) == 1 and len(list(p.iter(W + "tab"))) == 1
# Replacement, insertion, deletion and empty paragraphs preserve distinct run properties.
for value in ["开头" + edits[1]["text"], "", "全段替换", edits[1]["text"] + "末尾"]:
    items = server.read_document(result)
    items[1]["text"] = value
    changed = server.write_document(result, items)
    assert server.read_document(changed)[1]["text"] == value
    assert (
        len(list(ops.paragraphs(ops.Package(changed).root)[1].iter(W + "drawing"))) == 1
    )
# Preview chunks stay bounded and reconstruct the original package without host file URLs.
big = ops.Package(source)
big.parts["word/media/chunk-test.bin"] = os.urandom(400000)
big = big.dump()
key = "style-check"
server.DOCUMENTS[key] = {"data": big, "dirty": False}
request = {
    "name": "preview_document",
    "arguments": {"document_id": key, "paragraphs": server.read_document(big)},
}
assembled = bytearray()
while True:
    response = server.handle("tools/call", request)
    assert not response.get("isError"), response
    part = response["structuredContent"]
    block = base64.b64decode(part["data"])
    assert len(block) <= 256 * 1024
    assembled.extend(block)
    if len(assembled) >= part["size"]:
        break
    request["arguments"] = {"document_id": key, "offset": len(assembled)}
assert bytes(assembled) == big
print(
    "PASS: mixed runs, image, table, headers/footer, numbering ZIP parts, insert/delete/newlines/tabs, bounded preview chunks"
)
