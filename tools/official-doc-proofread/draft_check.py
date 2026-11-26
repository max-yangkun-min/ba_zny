"""Local draft batch save retains Word formatting and leaves failed saves retryable."""

import base64
from pathlib import Path
import server

source = (Path(__file__).parent / "dev/style-fixture.docx").read_bytes()
key = "draft-check"
server.DOCUMENTS[key] = {"data": source, "dirty": False}
ps = server.read_document(source)
ids = [f["id"] for p in ps for f in p["findings"] if f["action"] != "check"]
expected = server.resolve_document(source, ids, [])
edits = server.read_document(expected)
edits[1]["text"] = edits[1]["text"].replace("专人", "指定人员")
expected = server.write_document(expected, edits)
args = {
    "document_id": key,
    "accept": ids,
    "ignore": [],
    "paragraphs": [{"text": p["text"]} for p in edits],
    "include_preview": True,
}
params = {
    "name": "save_document",
    "arguments": args,
    "_meta": {server.FILES: {"write": {}}},
}


def fail(*args):
    raise server.BusinessError("请保留当前修改")


server.transfer = fail
response = server.handle("tools/call", params)
assert response["isError"]
assert server.DOCUMENTS[key]["data"] == source
written = []
server.transfer = lambda grant, data: written.append(data)
response = server.handle("tools/call", params)["structuredContent"]
assert response["saved"]
assert written == [expected]
assert base64.b64decode(response["preview"]["data"]) == expected
assert response["document"]["paragraphs"] == server.read_document(expected)
original = server.ops.Package(source)
actual = server.ops.Package(written[0])
for name, data in original.parts.items():
    if name not in ("word/document.xml", "word/comments.xml"):
        assert actual.parts[name] == data
print(
    "PASS: batch accept + manual edit + save, retry after write failure, preview and remaining anchors, unchanged Word parts"
)
