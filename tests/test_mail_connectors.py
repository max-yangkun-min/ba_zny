"""Offline protocol and fault tests for the two built-in mail connectors."""
import base64
import importlib.util
import imaplib
import json
from pathlib import Path
import smtplib
import subprocess
import sys
from email.message import EmailMessage

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("mail_connector", ROOT / "builtin/connector_runtime/mail.py")
mail = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mail)


def credentials(email="alice@qq.com", code="private-test-only"):
    return {"email": email, "authorization_code": code}


def invoke(name, arguments=None, email="alice@qq.com", code="private-test-only", provider="qq-mail"):
    return mail.dispatch(provider, {"method": "tools/call", "params": {
        "name": name, "arguments": arguments or {}, "_meta": {mail.NS + "credentials": credentials(email, code)},
    }})


def original_message():
    message = EmailMessage()
    message["From"] = "客户 <customer@example.com>"
    message["To"] = "alice@qq.com, team@example.com"
    message["Cc"] = "team@example.com, other@example.com"
    message["Reply-To"] = "reply@example.com"
    message["Subject"] = "项目进展"
    message["Message-ID"] = "<original@example.com>"
    message["References"] = "<parent@example.com>"
    message.set_content("中文正文")
    message.add_attachment(b"invoice-bytes", maintype="application", subtype="pdf", filename="发票.pdf")
    return message


class FakeIMAP:
    capabilities = (b"IMAP4rev1", b"ID", b"MOVE")

    def __init__(self, message=None):
        self.message = message or original_message()
        self.calls = []
        self.validity = b"100"
        self.missing = False
        self.size = len(self.message.as_bytes())
        self.login_error = None
        self.select_error = False
        self.logout_error = False

    def login(self, email, code):
        self.calls.append(("LOGIN", email, code))
        if self.login_error:
            raise self.login_error
        return "OK", []

    def _simple_command(self, *args):
        self.calls.append(args)
        return "OK", []

    def select(self, folder, readonly=False):
        self.calls.append(("SELECT", folder, readonly))
        return ("NO" if self.select_error else "OK"), []

    def response(self, key):
        return key, [self.validity]

    def list(self):
        return "OK", [b'(\\HasNoChildren) "/" "INBOX"', b'(\\HasNoChildren) "/" "&XfJT0ZAB-"', b'(\\Noselect) "/" "Root"']

    def uid(self, *args):
        self.calls.append(args)
        if args[0] == "SEARCH":
            if getattr(self, "literal", None) is not None:
                self.calls.append(("LITERAL", self.literal))
                self.literal = None
            return "OK", [b"1 2 3"]
        if args[0] in ("STORE", "MOVE"):
            return "OK", []
        if self.missing:
            return "OK", [None]
        if args[2] == "(RFC822.SIZE)":
            return "OK", [f"1 (RFC822.SIZE {self.size})".encode()]
        return "OK", [(b"1 (UID 3 FLAGS (\\Seen) BODY[] {100}", self.message.as_bytes()), b")"]

    def logout(self):
        self.calls.append(("LOGOUT",))
        if self.logout_error:
            raise OSError("private-test-only")


class FakeSMTP:
    def __init__(self):
        self.calls = []
        self.login_error = None
        self.send_error = None
        self.refused = {}
        self.quit_error = False

    def login(self, email, code):
        self.calls.append(("LOGIN", email, code))
        if self.login_error:
            raise self.login_error

    def send_message(self, message, **kwargs):
        self.calls.append(("SEND", message, kwargs))
        if self.send_error:
            raise self.send_error
        return self.refused

    def quit(self):
        self.calls.append(("QUIT",))
        if self.quit_error:
            raise OSError("private-test-only")

    def close(self):
        self.calls.append(("CLOSE",))


@pytest.fixture
def servers(monkeypatch):
    imap, smtp = FakeIMAP(), FakeSMTP()
    factories = []

    def factory(kind, client):
        def create(host, port, **kwargs):
            factories.append((kind, host, port, kwargs))
            return client
        return create

    monkeypatch.setattr(mail.imaplib, "IMAP4_SSL", factory("imap", imap))
    monkeypatch.setattr(mail.smtplib, "SMTP_SSL", factory("smtp", smtp))
    return imap, smtp, factories


def reference(email="alice@qq.com", code="private-test-only", folder="INBOX", validity="100", uid="3"):
    provider = "qq-mail" if email.endswith("qq.com") else "netease-mail"
    return mail.Mail(provider, credentials(email, code)).reference(folder, validity, uid)


@pytest.mark.parametrize("provider,email,imap_host", [
    ("qq-mail", "alice@qq.com", "imap.qq.com"), ("qq-mail", "alias@foxmail.com", "imap.qq.com"),
    ("netease-mail", "alice@163.com", "imap.163.com"), ("netease-mail", "alice@126.com", "imap.126.com"),
    ("netease-mail", "alice@yeah.net", "imap.yeah.net"),
])
def test_verify_requires_tls_imap_inbox_and_smtp(servers, provider, email, imap_host):
    imap, smtp, factories = servers
    result = invoke("connection_connect", provider=provider, email=email)
    assert result["structuredContent"]["account"]["label"] == email
    assert [(kind, host, port) for kind, host, port, _ in factories] == [
        ("imap", imap_host, 993), ("smtp", imap_host.replace("imap.", "smtp."), 465),
    ]
    assert all(params["ssl_context" if kind == "imap" else "context"].check_hostname for kind, _, _, params in factories)
    assert imap.calls[1][0] == "ID"
    assert ("SELECT", '"INBOX"', True) in imap.calls
    assert not any(call[0] == "SEND" for call in smtp.calls)
    assert "private-test-only" not in json.dumps(result)


@pytest.mark.parametrize("provider,email", [("qq-mail", "a@163.com"), ("netease-mail", "a@qq.com"),
    ("netease-mail", "a@vip.163.com"), ("qq-mail", "a@qq.com.evil.com"), ("qq-mail", "a\r\n@qq.com")])
def test_wrong_brand_or_invalid_address_never_opens_network(servers, provider, email):
    assert invoke("connection_connect", provider=provider, email=email)["isError"]
    assert not servers[2]


@pytest.mark.parametrize("side", ["imap", "smtp", "select"])
def test_verification_failure_does_not_report_connected(servers, side):
    imap, smtp, _ = servers
    if side == "imap":
        imap.login_error = mail.imaplib.IMAP4.error("private-test-only")
    elif side == "smtp":
        smtp.login_error = smtplib.SMTPAuthenticationError(535, b"private-test-only")
    else:
        imap.select_error = True
    result = invoke("connection_verify")
    assert result["isError"]
    assert "private-test-only" not in json.dumps(result)
    if side != "select":
        assert result["_meta"][mail.NS + "auth"]["status"] == "login_required"


def test_search_unicode_dates_and_pagination_leave_mail_unread(servers):
    imap, _, _ = servers
    result = invoke("messages_search", {"subject": '项目 "A"', "since": "2026-10-01", "before": "2026-11-01", "unread_only": True, "limit": 1, "offset": 1})
    data = result["structuredContent"]
    assert data["messages"][0]["subject"] == "项目进展"
    assert data["total"] == 3 and data["next_offset"] == 2
    search = next(call for call in imap.calls if call[0] == "SEARCH")
    assert ("LITERAL", '项目 "A"'.encode()) in imap.calls
    assert search[-1] == "SUBJECT"
    assert "01-Oct-2026" in search and "01-Nov-2026" in search
    assert any(call[:2] == ("FETCH", "2") and "BODY.PEEK" in call[2] for call in imap.calls)
    assert not any(call[0] == "STORE" for call in imap.calls)


def test_multiple_unicode_search_conditions_use_literal_wire_framing():
    class WireIMAP(imaplib.IMAP4):
        def open(self, *args):
            self.responses = [b"* PREAUTH ready\r\n"]
            self.sent = []
            self.pending_tag = None
            self.results = [b"1 2 3", b"2 3", b"3"]

        def _get_capabilities(self):
            self.capabilities = ("IMAP4REV1",)

        def readline(self):
            return self.responses.pop(0)

        def send(self, data):
            self.sent.append(data)
            if data == b"\r\n":
                return
            if self.pending_tag is None:
                data.decode("ascii")  # Commands cannot contain raw UTF-8.
                self.pending_tag = data.split()[0]
                assert data.endswith(b"}\r\n")
                self.expected_length = int(data.rsplit(b"{", 1)[1][:-3])
                self.responses.append(b"+ continue\r\n")
            else:
                assert len(data) == self.expected_length
                self.responses.extend([
                    b"* SEARCH " + self.results.pop(0) + b"\r\n",
                    self.pending_tag + b" OK search complete\r\n",
                ])
                self.pending_tag = None

    client = WireIMAP()
    client.state = "SELECTED"
    values = [('TEXT', '项目 "A"'), ('FROM', '张三'), ('SUBJECT', '合同')]
    result = mail.search_uids(client, ["UNSEEN", "SINCE", "01-Oct-2026"], [
        (field, value.encode()) for field, value in values
    ])
    assert result == [b"3"]
    assert b'UID SEARCH CHARSET UTF-8 UNSEEN SINCE 01-Oct-2026 TEXT {' in client.sent[0]
    for index, (_, value) in enumerate(values):
        assert client.sent[index * 3 + 1] == value.encode()
        assert client.sent[index * 3 + 2] == b"\r\n"


def test_chinese_mailbox_roundtrip_and_folder_list(servers):
    name = '项目 & "记录"'
    assert mail.decode_folder(mail.encode_folder(name)) == name
    result = invoke("folders_list")["structuredContent"]["folders"]
    assert result[1]["folder"] == "已发送"
    assert not result[2]["selectable"]
    invoke("messages_search", {"folder": name})
    assert ("SELECT", mail.quoted(mail.encode_folder(name)), True) in servers[0].calls


@pytest.mark.parametrize("change", ["account", "code", "validity", "tamper"])
def test_reference_cannot_cross_account_or_mailbox_generation(servers, change):
    ref = reference()
    email, code = "alice@qq.com", "private-test-only"
    if change == "account":
        email = "bob@qq.com"
    elif change == "code":
        code = "replacement-code"
    elif change == "validity":
        servers[0].validity = b"101"
    else:
        raw = bytearray(base64.urlsafe_b64decode(ref))
        raw[-3] ^= 1
        ref = base64.urlsafe_b64encode(raw).decode()
    result = invoke("message_get", {"id": ref}, email=email, code=code)
    assert result["structuredContent"]["code"] == "STALE_REFERENCE"
    assert not any(call[0] == "FETCH" for call in servers[0].calls)


def test_read_mime_download_attachment_without_overwrite(servers, tmp_path):
    args = {"id": reference()}
    data = invoke("message_get", args)["structuredContent"]
    assert data["body"] == "中文正文\n" and data["body_type"] == "text/plain"
    assert data["attachments"] == [{"index": 0, "filename": "发票.pdf", "content_type": "application/pdf", "size": 13}]
    destination = tmp_path / "发票.pdf"
    result = invoke("attachment_download", {**args, "attachment": 0, "destination": str(destination)})
    assert result["structuredContent"]["path"] == str(destination)
    assert destination.read_bytes() == b"invoice-bytes"
    assert invoke("attachment_download", {**args, "attachment": 0, "destination": str(destination)})["structuredContent"]["code"] == "FILE_EXISTS"
    assert destination.read_bytes() == b"invoice-bytes"
    assert not any(call[0] == "STORE" for call in servers[0].calls)


@pytest.mark.parametrize("case", ["missing", "large"])
def test_missing_and_oversize_mail_are_explicit(servers, case):
    if case == "missing":
        servers[0].missing = True
    else:
        servers[0].size = mail.MAX_MAIL + 1
    result = invoke("message_get", {"id": reference()})
    assert result["structuredContent"]["code"] == ("NOT_FOUND" if case == "missing" else "TOO_LARGE")
    assert len([call for call in servers[0].calls if call[0] == "FETCH"]) == 1


def test_html_and_unknown_charset_are_returned_as_data(servers):
    original = EmailMessage()
    original.set_content("<b>你好</b>", subtype="html")
    original.set_param("charset", "unknown-encoding")
    servers[0].message = original
    result = invoke("message_get", {"id": reference()})["structuredContent"]
    assert result["body_type"] == "text/html" and "<b>你好</b>" in result["body"]


def test_send_pins_sender_hides_bcc_and_uploads_chinese_attachment(servers, tmp_path):
    file = tmp_path / "资料.txt"
    file.write_text("附件内容")
    result = invoke("message_send", {"to": ["to@example.com"], "cc": ["cc@example.com"], "bcc": ["secret@example.com"],
        "subject": "中文主题", "body": "你好", "attachments": [str(file)]})
    assert result["structuredContent"]["status"] == "submitted"
    _, message, envelope = next(call for call in servers[1].calls if call[0] == "SEND")
    assert message["From"] == "alice@qq.com" and message["Subject"] == "中文主题" and "Bcc" not in message
    assert envelope["to_addrs"] == ["to@example.com", "cc@example.com", "secret@example.com"]
    assert next(message.iter_attachments()).get_filename() == "资料.txt"
    assert "private-test-only" not in json.dumps(result)


def test_partial_recipient_rejection_does_not_claim_all_sent(servers):
    servers[1].refused = {"bad@example.com": (550, b"private-test-only")}
    data = invoke("message_send", {"to": ["good@example.com", "bad@example.com"], "subject": "test", "body": "body"})["structuredContent"]
    assert data["status"] == "partially_submitted" and data["accepted"] == ["good@example.com"]
    assert data["rejected"] == [{"email": "bad@example.com", "code": 550}]
    assert "private-test-only" not in json.dumps(data)


@pytest.mark.parametrize("error,code", [
    (OSError("private-test-only"), "OUTCOME_UNKNOWN"),
    (smtplib.SMTPServerDisconnected("private-test-only"), "OUTCOME_UNKNOWN"),
    (smtplib.SMTPRecipientsRefused({"a@example.com": (550, b"private-test-only")}), "RECIPIENTS_REFUSED"),
    (smtplib.SMTPDataError(554, b"private-test-only"), "SEND_REJECTED"),
])
def test_send_faults_do_not_retry_and_preserve_unknown_message_id(servers, error, code):
    servers[1].send_error = error
    result = invoke("message_send", {"to": ["a@example.com"], "subject": "test", "body": "body"})
    assert result["structuredContent"]["code"] == code
    assert len([call for call in servers[1].calls if call[0] == "SEND"]) == 1
    if code == "OUTCOME_UNKNOWN":
        assert result["structuredContent"]["message_id_header"].endswith("@qq.com>")
    assert "private-test-only" not in json.dumps(result)


def test_cleanup_faults_do_not_hide_successful_send_or_read(servers):
    servers[1].quit_error = servers[0].logout_error = True
    assert invoke("message_send", {"to": ["a@example.com"], "subject": "test", "body": "body"})["structuredContent"]["status"] == "submitted"
    assert "body" in invoke("message_get", {"id": reference()})["structuredContent"]


def test_reply_uses_reply_to_thread_headers_and_reply_all_excludes_self(servers):
    invoke("message_reply", {"id": reference(), "body": "收到", "reply_all": True})
    _, message, envelope = next(call for call in servers[1].calls if call[0] == "SEND")
    assert message["To"] == "reply@example.com" and message["Subject"] == "Re: 项目进展"
    assert message["In-Reply-To"] == "<original@example.com>"
    assert "<parent@example.com> <original@example.com>" == message["References"]
    assert envelope["to_addrs"] == ["reply@example.com", "team@example.com", "other@example.com"]


def test_forward_preserves_original_attachment_as_eml(servers):
    invoke("message_forward", {"id": reference(), "to": ["other@example.com"], "body": "请参考"})
    message = next(call[1] for call in servers[1].calls if call[0] == "SEND")
    part = next(message.iter_attachments())
    assert part.get_content_type() == "message/rfc822" and part.get_filename() == "original.eml"
    assert next(part.get_payload()[0].iter_attachments()).get_filename() == "发票.pdf"


@pytest.mark.parametrize("body", [{"to": ["a@example.com\r\nBcc: bad@example.com"], "subject": "test"},
    {"to": ["a@example.com"], "subject": "test\r\nBcc: bad@example.com"},
    {"to": [], "subject": "test"}, {"to": ["a@example.com"], "subject": "test", "attachments": ["relative.txt"]}])
def test_invalid_send_input_never_reaches_smtp(servers, body):
    assert invoke("message_send", {"body": "body", **body})["isError"]
    assert not servers[1].calls


def test_attachment_total_limit_prevents_sending(servers, tmp_path, monkeypatch):
    monkeypatch.setattr(mail, "MAX_ATTACHMENTS", 5)
    file = tmp_path / "large.txt"
    file.write_bytes(b"123456")
    assert invoke("message_send", {"to": ["a@example.com"], "subject": "test", "body": "body", "attachments": [str(file)]})["structuredContent"]["code"] == "TOO_LARGE"
    assert not servers[1].calls


def test_mark_read_and_move_never_expunge_other_mail(servers):
    invoke("message_mark_read", {"id": reference(), "read": False})
    assert ("STORE", "3", "-FLAGS.SILENT", "(\\Seen)") in servers[0].calls
    invoke("message_move", {"id": reference(), "destination_folder": "归档"})
    assert ("MOVE", "3", mail.quoted(mail.encode_folder("归档"))) in servers[0].calls
    assert not any(call[0] in ("EXPUNGE", "CLOSE", "COPY") for call in servers[0].calls)
    servers[0].capabilities = (b"IMAP4rev1",)
    assert invoke("message_move", {"id": reference(), "destination_folder": "INBOX"})["structuredContent"]["code"] == "MOVE_UNSUPPORTED"


def test_packaged_runtimes_match_shared_source():
    spec = importlib.util.spec_from_file_location("sync_mail", ROOT / "scripts/sync_mail_connectors.py")
    sync = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(sync)
    sync.sync(check=True)


@pytest.mark.process
@pytest.mark.parametrize("provider", ["qq-mail", "netease-mail"])
def test_self_contained_snapshot_runs_stdio_mcp(tmp_path, provider):
    source = ROOT / "builtin/connectors" / provider / "server.py"
    target = tmp_path / "server.py"
    target.write_bytes(source.read_bytes())
    messages = [
        {"id": 1, "method": "initialize", "params": {"protocolVersion": "2025-03-26"}},
        {"method": "notifications/initialized"}, {"id": 2, "method": "tools/list"},
        {"id": 3, "method": "tools/call", "params": {"name": "connection_connect"}},
    ]
    result = subprocess.run([sys.executable, "-B", str(target), provider], input="\n".join(json.dumps(value) for value in messages) + "\n",
        text=True, capture_output=True, timeout=5, cwd=tmp_path)
    assert result.returncode == 0 and not result.stderr
    replies = [json.loads(line) for line in result.stdout.splitlines()]
    assert len(replies) == 3
    assert replies[0]["result"]["serverInfo"]["name"] == provider
    assert len(replies[1]["result"]["tools"]) == 12
    assert replies[2]["result"]["isError"]


@pytest.mark.parametrize("params", [[], "bad", {"name": "message_get", "arguments": [1]},
    {"name": "connection_connect", "_meta": [1]},
    {"name": "connection_connect", "_meta": {mail.NS + "credentials": [1]}}])
def test_invalid_mcp_parameter_shapes_do_not_crash_or_echo(params):
    result = mail.dispatch("qq-mail", {"method": "tools/call", "params": params})
    assert result["isError"]


def test_close_failure_does_not_turn_accepted_mail_into_retry(servers, monkeypatch):
    def fail_close():
        raise OSError("private-test-only")
    monkeypatch.setattr(servers[1], "close", fail_close)
    result = invoke("message_send", {"to": ["a@example.com"], "subject": "test", "body": "body"})
    assert result["structuredContent"]["status"] == "submitted"


def test_transient_imap_disconnect_does_not_expire_valid_credentials(servers):
    servers[0].login_error = mail.imaplib.IMAP4.abort("private-test-only")
    result = invoke("connection_verify")
    assert result["structuredContent"]["code"] == "UNREACHABLE"
    assert "_meta" not in result and "private-test-only" not in json.dumps(result)
