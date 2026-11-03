"""Run with: uv run python tests/fixtures/plugins/docx-opener-demo/self_check.py."""

import io
import json
import subprocess
import sys
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from xml.etree import ElementTree as ET

import server


def fixture():
    parts = {
        "[Content_Types].xml": """<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/comments.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml"/></Types>""",
        "_rels/.rels": """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>""",
        "word/_rels/document.xml.rels": """<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments" Target="comments.xml"/></Relationships>""",
        "word/document.xml": f'''<w:document xmlns:w="{server.W[1:-1]}"><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:rPr><w:b/></w:rPr><w:t>通 知</w:t></w:r></w:p><w:p><w:pPr><w:spacing w:after="120"/></w:pPr><w:r><w:t>请😀</w:t></w:r><w:commentRangeStart w:id="0"/><w:r><w:t>按</w:t></w:r><w:r><w:t>排</w:t></w:r><w:commentRangeEnd w:id="0"/><w:r><w:commentReference w:id="0"/></w:r><w:r><w:t>工作。</w:t></w:r></w:p><w:p><w:r><w:t>保持不变。</w:t></w:r></w:p><w:sectPr/></w:body></w:document>''',
        "word/comments.xml": f'''<w:comments xmlns:w="{server.W[1:-1]}"><w:comment w:id="0" w:author="AI校对"><w:p><w:r><w:t>[高] 建议：安排；原因：错别字</w:t></w:r></w:p></w:comment></w:comments>''',
        "word/media/keep.bin": "untouched attachment",
    }
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as archive:
        for name, value in parts.items():
            archive.writestr(name, value)
    return output.getvalue()


def check_roundtrip(data):
    parsed = server.read_document(data)
    assert parsed[0]["heading"] == 1
    assert parsed[1]["findings"] == [
        {
            "start": 2,
            "end": 4,
            "original": "按排",
            "confidence": "高",
            "suggestion": "安排",
            "reason": "错别字",
        }
    ]
    assert server.write_document(data, parsed) == data
    parsed[0]["text"] = " 新通知 "
    saved = server.write_document(data, parsed)
    assert server.read_document(saved)[0]["text"] == " 新通知 "
    assert server.read_document(saved)[1]["findings"] == parsed[1]["findings"]
    with (
        zipfile.ZipFile(io.BytesIO(data)) as original,
        zipfile.ZipFile(io.BytesIO(saved)) as result,
    ):
        for name in original.namelist():
            if name != "word/document.xml":
                assert original.read(name) == result.read(name), name
        old = ET.fromstring(original.read("word/document.xml"))
        new = ET.fromstring(result.read("word/document.xml"))
        for index in [1, 2]:
            assert ET.tostring(server.paragraphs(old)[index]) == ET.tostring(
                server.paragraphs(new)[index]
            )
        assert (
            server.paragraphs(new)[0].find(
                server.W + "r/" + server.W + "rPr/" + server.W + "b"
            )
            is not None
        )
    try:
        server.write_document(data, [])
    except ValueError:
        pass
    else:
        raise AssertionError("Changed paragraph count must be rejected")
    return saved


def main():
    subprocess.run(["node", str(Path(__file__).with_name("editor_check.cjs"))], check=True)
    data = fixture()
    check_roundtrip(data)
    # Exercise the zero-dependency fallback even when python-docx is installed.
    document, xml = server.Document, server.ET
    server.Document, server.ET = None, ET
    check_roundtrip(data)
    server.Document, server.ET = document, xml
    uploaded = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            assert self.headers["Authorization"] == "Bearer read-secret"
            self.send_response(200)
            self.end_headers()
            self.wfile.write(data)

        def do_PUT(self):
            assert self.headers["Authorization"] == "Bearer write-secret"
            uploaded.append(self.rfile.read(int(self.headers["Content-Length"])))
            self.send_response(200)
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    process = subprocess.Popen(
        [sys.executable, str(Path(__file__).with_name("server.py"))],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    sequence = 0

    def rpc(method, params):
        nonlocal sequence
        sequence += 1
        process.stdin.write(
            json.dumps(
                {"jsonrpc": "2.0", "id": sequence, "method": method, "params": params}
            )
            + "\n"
        )
        process.stdin.flush()
        message = json.loads(process.stdout.readline())
        assert message["id"] == sequence
        return message

    try:
        assert (
            rpc("initialize", {"protocolVersion": "2025-06-18"})["result"][
                "capabilities"
            ]["tools"]
            == {}
        )
        assert all(
            tool["_meta"]["ui"]["visibility"] == ["app"]
            for tool in rpc("tools/list", {})["result"]["tools"]
        )
        html = rpc("resources/read", {"uri": server.URI})["result"]["contents"][0]
        assert html["mimeType"] == server.MIME
        assert len(html["text"].encode()) < 2 * 1024 * 1024
        assert "2026-01-26" in html["text"] and "ui/message" in html["text"]
        assert rpc("missing", {})["error"]["code"] == -32601
        origin = f"http://127.0.0.1:{http.server_port}"
        loaded = rpc(
            "tools/call",
            {
                "name": "load_document",
                "_meta": {
                    server.FILES: {"read": [{"url": origin, "token": "read-secret"}]}
                },
            },
        )["result"]["structuredContent"]
        loaded["paragraphs"][0]["text"] = "更新的通知"
        response = rpc(
            "tools/call",
            {
                "name": "save_document",
                "arguments": loaded,
                "_meta": {
                    server.FILES: {"write": {"url": origin, "token": "write-secret"}}
                },
            },
        )["result"]
        assert response["structuredContent"]["saved"]
        assert server.read_document(uploaded[0])[0]["text"] == "更新的通知"
        assert (
            server.read_document(uploaded[0])[1]["findings"][0]["suggestion"] == "安排"
        )
        denied = rpc("tools/call", {"name": "load_document"})["result"]
        assert denied["isError"] and "secret" not in json.dumps(denied)
    finally:
        process.stdin.close()
        process.wait(timeout=5)
        http.shutdown()
        http.server_close()
        thread.join(timeout=5)
    print(
        "PASS: DOCX text/style/comment round trips (native + fallback), stdio JSON-RPC, authorized GET/PUT"
    )


if __name__ == "__main__":
    main()
