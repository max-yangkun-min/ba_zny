"""Offline integration checks: uv run --with python-docx==1.2.0 python self_check.py."""

import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import zipfile
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from docx import Document
import server

ops = server.ops
SCRIPT = Path(server.__file__).parent / "skills/official-doc-proofread/scripts/write_comments.py"


def fixture():
    doc = Document()
    doc.add_heading("通知", 1)
    p = doc.add_paragraph()
    p.add_run("请😀")
    p.add_run("按").bold = True
    p.add_run("排").italic = True
    p.add_run("报消，报消。")
    doc.add_paragraph("空置备用。")
    doc.add_paragraph("正文不变。")
    p = doc.add_table(rows=1, cols=1).cell(0, 0).paragraphs[0]
    p.add_run("表格报消")
    data = io.BytesIO()
    doc.save(data)
    package = ops.Package(data.getvalue())
    package.parts["word/media/keep.bin"] = b"untouched attachment"
    return package.dump()


def finding(paragraph=1, original="按排", suggestion="安排", **kwargs):
    return {
        "paragraph": paragraph,
        "original": original,
        "suggestion": suggestion,
        "reason": "核对用字",
        "category": "错别字",
        "confidence": "高",
        **kwargs,
    }


def check_package(data):
    output, report = ops.write_findings(
        data,
        [
            finding(),
            finding(original="报消", suggestion="报销", occurrence=2),
            finding(paragraph=2, original="空置", suggestion="", category="用词"),
            finding(
                paragraph=3,
                original="正文",
                suggestion="—",
                confidence="低",
                category="规范表述",
            ),
        ],
    )
    assert report == {"written": 4, "errors": []}
    assert [p["text"] for p in server.read_document(data)] == [
        p["text"] for p in server.read_document(output)
    ]
    parsed = server.read_document(output)
    f, second = parsed[1]["findings"]
    assert (f["start"], f["end"], f["original"], f["id"], f["paragraph"]) == (
        2,
        4,
        "按排",
        "c0",
        1,
    )
    assert second["start"] == 7  # Unicode code points, including 😀 as one.
    assert parsed[2]["findings"][0]["action"] == "delete"
    assert parsed[3]["findings"][0]["action"] == "check"
    # Preserve human comments on repeated AI runs.
    package = ops.Package(output)
    human = ops.ET.SubElement(
        package.comments,
        ops.W + "comment",
        {ops.W + "id": "99", ops.W + "author": "人工"},
    )
    p = ops.ET.SubElement(human, ops.W + "p")
    r = ops.ET.SubElement(p, ops.W + "r")
    ops.ET.SubElement(r, ops.W + "t").text = "人工意见"
    ops.anchor(ops.paragraphs(package.root)[1], 0, 1, "99")
    with_human = package.dump()
    rewritten, report = ops.write_findings(with_human, [finding()])
    assert report["written"] == 1
    assert len(server.read_document(rewritten)[1]["findings"]) == 1
    assert len(ops.Package(rewritten).comments) == 2
    assert any(
        c.get(ops.W + "author") == "人工" for c in ops.Package(rewritten).comments
    )
    # Legacy and mixed fullwidth/halfwidth variants.
    for value, confidence, category, suggestion in [
        ("[高] 建议：安排；原因：旧格式", "高", "用词", "安排"),
        ("【中】（标点） 建议:，;原因:半角分隔", "中", "标点", "，"),
        ("［低］［语病］：建议：—﹔原因：需核实", "低", "语病", "—"),
        ("(高)[错别字] 建议:;原因:删除重复字", "高", "错别字", ""),
    ]:
        result = server.parse_comment(value)
        assert result and (
            result["confidence"],
            result["category"],
            result["suggestion"],
        ) == (confidence, category, suggestion)
    assert server.parse_comment("其他批注") is None
    # Accept and ignore are in-memory changes; all original ZIP attachments survive.
    resolved = server.resolve_document(output, ["c0", "c2"], ["c1"])
    assert server.read_document(resolved)[1]["text"] == "请😀安排报消，报消。"
    assert server.read_document(resolved)[2]["text"] == "备用。"
    assert sum(len(p["findings"]) for p in server.read_document(resolved)) == 1
    nodes = ops.paragraphs(ops.Package(resolved).root)
    runs = list(nodes[1].iter(ops.W + "r"))
    assert any(
        ops.text_of(r) == "安" and r.find(ops.W + "rPr/" + ops.W + "b") is not None
        for r in runs
    )
    assert any(
        ops.text_of(r) == "排" and r.find(ops.W + "rPr/" + ops.W + "i") is not None
        for r in runs
    )
    edits = server.read_document(resolved)
    edits[3]["text"] = "手动编辑。"
    saved = server.write_document(resolved, edits)
    assert server.read_document(saved)[3]["text"] == "手动编辑。"
    assert not any(p["findings"] for p in server.read_document(saved))
    assert server.write_document(saved, server.read_document(saved)) == saved
    with zipfile.ZipFile(io.BytesIO(saved)) as archive:
        assert archive.read("word/media/keep.bin") == b"untouched attachment"
    original_p = ops.paragraphs(ops.Package(output).root)[0]
    assert ops.ET.tostring(original_p) == ops.ET.tostring(
        ops.paragraphs(ops.Package(saved).root)[0]
    )
    # Different-length replacement leaves surrounding text and subsequent offsets intact.
    expanded = server.resolve_document(output, [], ["c0"])
    expanded = server.resolve_document(expanded, ["c1"], [])
    assert server.read_document(expanded)[1]["text"] == "请😀按排报消，报销。"
    long, _ = ops.write_findings(
        data,
        [
            finding(suggestion="安排妥当"),
            finding(original="报消", suggestion="报销", occurrence=2),
        ],
    )
    long = server.resolve_document(long, ["c0"], [])
    assert server.read_document(long)[1]["findings"][0]["start"] == 9
    # Fallback read/ignore works, accepting/manual editing is explicitly blocked.
    native = server.Document
    try:
        server.Document = None
        assert server.read_document(output) == parsed
        assert (
            not server.read_document(server.resolve_document(output, [], ["c0"]))[1][
                "findings"
            ][0]["id"]
            == "c0"
        )
        try:
            server.resolve_document(output, ["c0"], [])
        except server.BusinessError:
            pass
        else:
            raise AssertionError("fallback must explain its editing limitation")
    finally:
        server.Document = native
    return output


def check_cli(data):
    with tempfile.TemporaryDirectory() as folder:
        docx = Path(folder) / "test.docx"
        findings = Path(folder) / "findings.json"
        docx.write_bytes(data)
        items = [
            finding(),
            finding(original="找不到"),
            finding(paragraph=-1),
            finding(occurrence=0),
            None,
            finding(confidence="不确定"),
            finding(reason="非法\x01字符"),
            finding(suggestion="文字; 原因：不能混入分隔串"),
        ]
        findings.write_text(json.dumps(items, ensure_ascii=False))
        run = subprocess.run(
            [sys.executable, str(SCRIPT), str(docx), str(findings)],
            capture_output=True,
            text=True,
        )
        report = json.loads(run.stdout)
        assert (
            run.returncode == 1
            and report["written"] == 1
            and len(report["errors"]) == 7
        )
        assert [e["index"] for e in report["errors"]] == list(range(1, 8))
        assert len(server.read_document(docx.read_bytes())[1]["findings"]) == 1
        assert not list(Path(folder).glob("*.tmp"))
        dump = subprocess.run(
            [sys.executable, str(SCRIPT), "--dump", str(docx)],
            capture_output=True,
            text=True,
            check=True,
        )
        assert [json.loads(line)["text"] for line in dump.stdout.splitlines()] == [
            p["text"] for p in server.read_document(data)
        ]
        # Real no-site-packages process exercises stdlib XML only.
        fallback = subprocess.run(
            [sys.executable, "-S", str(SCRIPT), "--dump", str(docx)],
            capture_output=True,
            text=True,
            check=True,
        )
        assert fallback.stdout == dump.stdout
        subprocess.run(
            [
                sys.executable,
                "-S",
                "-c",
                "from pathlib import Path; import server, sys; "
                "assert server.Document is None; "
                "data = Path(sys.argv[1]).read_bytes(); "
                "key = server.read_document(data)[1]['findings'][0]['id']; "
                "data = server.resolve_document(data, [], [key]); "
                "assert not any(p['findings'] for p in server.read_document(data)); "
                "assert server.write_document(data, server.read_document(data)) == data",
                str(docx),
            ],
            cwd=Path(server.__file__).parent,
            capture_output=True,
            check=True,
        )
        findings.write_text("[]")
        subprocess.run(
            [sys.executable, str(SCRIPT), str(docx), str(findings)],
            capture_output=True,
            check=True,
        )
        assert not any(p["findings"] for p in server.read_document(docx.read_bytes()))


def check_rpc(data):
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

        def log_message(self, *args):
            pass

    http = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=http.serve_forever, daemon=True)
    thread.start()
    process = subprocess.Popen(
        [sys.executable, server.__file__],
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
        result = json.loads(process.stdout.readline())
        assert result["id"] == sequence
        return result

    try:
        assert (
            rpc("initialize", {})["result"]["serverInfo"]["name"]
            == "official-doc-proofread"
        )
        assert all(
            t["_meta"]["ui"]["visibility"] == ["app"]
            for t in rpc("tools/list", {})["result"]["tools"]
        )
        assert (
            len(
                rpc("resources/read", {"uri": server.URI})["result"]["contents"][0][
                    "text"
                ].encode()
            )
            < 2 * 1024 * 1024
        )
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
        assert loaded["summary"]["total"] == 4 and not loaded["dirty"]
        key = loaded["document_id"]
        result = rpc(
            "tools/call",
            {
                "name": "resolve_findings",
                "arguments": {"document_id": key, "accept": ["c0"], "ignore": ["c1"]},
            },
        )["result"]["structuredContent"]
        assert result["dirty"] and result["summary"]["total"] == 2
        denied = rpc(
            "tools/call",
            {
                "name": "resolve_findings",
                "arguments": {"document_id": key, "accept": ["c3"], "ignore": []},
            },
        )["result"]
        assert denied["isError"] and "人工核实" in denied["content"][0]["text"]
        result["paragraphs"][2]["text"] = "手工修改后保存。"
        saved = rpc(
            "tools/call",
            {
                "name": "save_document",
                "arguments": result,
                "_meta": {
                    server.FILES: {"write": {"url": origin, "token": "write-secret"}}
                },
            },
        )["result"]
        assert saved["structuredContent"]["saved"] is True
        import base64
        assert base64.b64decode(saved["structuredContent"]["preview"]["data"]) == uploaded[0]
        assert server.read_document(uploaded[0])[1]["text"].startswith("请😀安排")
        assert server.read_document(uploaded[0])[2]["text"] == "手工修改后保存。"
        assert sum(len(p["findings"]) for p in server.read_document(uploaded[0])) == 1
        denied = rpc("tools/call", {"name": "load_document"})["result"]
        assert denied["isError"] and "secret" not in json.dumps(denied)
        expired = rpc(
            "tools/call",
            {
                "name": "save_document",
                "arguments": {"document_id": "missing", "paragraphs": []},
            },
        )["result"]
        assert expired["content"][0]["text"] == server.EXPIRED
        # Cache capacity is enforced by the same load path.
        for _ in range(16):
            rpc(
                "tools/call",
                {
                    "name": "load_document",
                    "_meta": {
                        server.FILES: {
                            "read": [{"url": origin, "token": "read-secret"}]
                        }
                    },
                },
            )
        expired = rpc(
            "tools/call",
            {"name": "resolve_findings", "arguments": {"document_id": key}},
        )["result"]
        assert expired["content"][0]["text"] == server.EXPIRED
    finally:
        process.stdin.close()
        process.wait(timeout=5)
        http.shutdown()
        http.server_close()
        thread.join(timeout=5)


def main():
    data = fixture()
    commented = check_package(data)
    check_cli(data)
    check_rpc(commented)
    skill = Path(server.__file__).parent / "skills/official-doc-proofread/SKILL.md"
    numbered = "".join(
        f"{i:6d}\t{line}\n" for i, line in enumerate(skill.read_text().splitlines(), 1)
    )
    assert len(numbered) + 100 < 20000
    print(
        f"PASS: 批注脚本、宽容解析、Unicode 偏移、跨 run 格式、采纳/忽略/保存、标准库降级、失败报告、stdio/授权 GET/PUT、16 份缓存；SKILL 编号后 {len(numbered)} 字符"
    )


if __name__ == "__main__":
    main()
