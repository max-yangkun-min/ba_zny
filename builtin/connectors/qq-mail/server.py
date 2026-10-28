# Generated from builtin/connector_runtime/mail.py; run scripts/sync_mail_connectors.py.
"""Shared stdlib mail MCP runtime. Materialize with scripts/sync_mail_connectors.py."""

import base64
import contextlib
import datetime
import email.errors
import email.policy
import email.utils
import hashlib
import hmac
import imaplib
import json
import mimetypes
from pathlib import Path
import re
import smtplib
import ssl
import sys
from email.message import EmailMessage
from email.parser import BytesParser

NS = "cn.com.bladeai.agent/"
MAX_MAIL = 25 * 1024 * 1024
MAX_ATTACHMENTS = 15 * 1024 * 1024
MAX_BODY = 50000
PROVIDERS = {
    "qq-mail": {"qq.com": ("imap.qq.com", "smtp.qq.com"), "foxmail.com": ("imap.qq.com", "smtp.qq.com")},
    "netease-mail": {domain: ("imap." + domain, "smtp." + domain) for domain in ("163.com", "126.com", "yeah.net")},
}


def obj(properties=None, required=()):
    return {"type": "object", "properties": properties or {}, "required": list(required), "additionalProperties": False}


def string(description, **kwargs):
    return {"type": "string", "description": description, **kwargs}


REF = {"id": string("从本连接器查询结果取得的邮件 id；不可使用其他账号或旧连接的引用")}
ADDRESSES = {"type": "array", "items": string("完整邮箱地址"), "maxItems": 50}
COMPOSE = {
    "to": {**ADDRESSES, "minItems": 1}, "cc": ADDRESSES, "bcc": ADDRESSES,
    "subject": string("邮件主题", maxLength=998), "body": string("邮件正文（纯文本）", maxLength=200000),
    "attachments": {"type": "array", "items": string("沙盒内附件文件的完整路径"), "maxItems": 10},
}
TOOLS = [
    {"name": name, "description": description, "inputSchema": schema}
    for name, description, schema in [
        ("connection_connect", "连接邮箱并验证收信与发信权限", obj()),
        ("connection_verify", "验证邮箱收发权限是否仍有效", obj()),
        ("connection_disconnect", "断开邮箱连接", obj()),
        ("folders_list", "列出邮箱文件夹；查询时使用返回的 folder 值", obj()),
        ("messages_search", "搜索或列出邮件，按新到旧返回；不改变已读状态。支持中文关键词", obj({
            "folder": string("folders_list 返回的 folder，默认 INBOX"),
            "keyword": string("正文或邮件头包含的关键词", maxLength=200),
            "sender": string("发件人地址或名称", maxLength=200),
            "subject": string("主题包含的关键词", maxLength=200),
            "message_id_header": string("RFC Message-ID，用于核对发送结果；搜索已发送文件夹", maxLength=998),
            "since": string("起始日期 YYYY-MM-DD（包含）"), "before": string("截止日期 YYYY-MM-DD（不包含）"),
            "unread_only": {"type": "boolean"},
            "limit": {"type": "integer", "minimum": 1, "maximum": 50, "default": 10},
            "offset": {"type": "integer", "minimum": 0, "maximum": 100000, "default": 0},
        })),
        ("message_get", "读取正文和附件清单，不自动标记已读；正文最多返回 50000 个字符", obj(REF, ("id",))),
        ("attachment_download", "下载普通附件至沙盒完整路径，不覆盖现有文件；附件序号来自 message_get", obj({
            **REF, "attachment": {"type": "integer", "minimum": 0},
            "destination": string("保存到的沙盒完整文件路径；必须尚不存在"),
        }, ("id", "attachment", "destination"))),
        ("message_send", "使用当前邮箱发送邮件，可抄送、密送及附加沙盒文件；结果未知时先核对，勿直接重发", obj(COMPOSE, ("to", "subject", "body"))),
        ("message_reply", "回复指定邮件，使用原邮件 Reply-To/发件人及会话引用；结果未知时先核对", obj({
            **REF, "body": COMPOSE["body"], "attachments": COMPOSE["attachments"], "reply_all": {"type": "boolean"},
        }, ("id", "body"))),
        ("message_forward", "转发指定邮件，将原邮件（含原附件）作为 eml 附件发送；结果未知时先核对", obj({
            **REF, **COMPOSE,
        }, ("id", "to", "body"))),
        ("message_mark_read", "设置邮件的已读或未读状态", obj({**REF, "read": {"type": "boolean"}}, ("id", "read"))),
        ("message_move", "移动邮件至已有文件夹；仅在服务器支持 MOVE 时可用，不永久删除邮件", obj({
            **REF, "destination_folder": string("folders_list 返回的目标 folder"),
        }, ("id", "destination_folder"))),
    ]
]


class MailError(Exception):
    def __init__(self, code, **details):
        self.code, self.details = code, details


def text(value, limit=1000):
    if not isinstance(value, str) or len(value) > limit or any(c in value for c in "\r\n\x00"):
        raise MailError("INVALID_INPUT")
    return value


def quoted(value):
    return '"' + text(value).replace("\\", "\\\\").replace('"', '\\"') + '"'


def checked(response):
    status, data = response
    if status != "OK":
        raise MailError("MAIL_ERROR")
    return data


def search_uids(client, criteria, literals):
    # imaplib supports one synchronizing literal per command. Search each
    # non-ASCII condition separately and intersect UIDs to retain AND semantics.
    matches = None
    for index, (field, value) in enumerate(literals or [(None, None)]):
        args = list(criteria) if index == 0 else []
        if field is not None:
            args.append(field)
            client.literal = value
        data = checked(client.uid("SEARCH", "CHARSET", "UTF-8", *args))
        current = set((data[0] or b"").split())
        if any(not uid.isdigit() for uid in current):
            raise MailError("MAIL_ERROR")
        matches = current if matches is None else matches & current
        if not matches:
            break
    return sorted(matches, key=int, reverse=True)


def encode_folder(value):
    result, pending = [], []

    def flush():
        if pending:
            encoded = base64.b64encode("".join(pending).encode("utf-16-be")).decode().rstrip("=").replace("/", ",")
            result.append("&" + encoded + "-")
            pending.clear()

    for char in text(value):
        if " " <= char <= "~":
            flush()
            result.append("&-" if char == "&" else char)
        else:
            pending.append(char)
    flush()
    return "".join(result)


def decode_folder(value):
    def decode(match):
        data = match[1]
        return base64.b64decode(data.replace(",", "/") + "=" * (-len(data) % 4)).decode("utf-16-be") if data else "&"
    return re.sub(r"&([^-]*)-", decode, value)


def address_list(values):
    if not isinstance(values, list) or len(values) > 50:
        raise MailError("INVALID_INPUT")
    result = []
    for value in values:
        # Require mailbox addresses, not display names or extra RFC headers.
        value = text(value, 254)
        if not re.fullmatch(r'[^\s<>(),;:"\\@]+@[^\s<>(),;:"\\@]+\.[^\s<>(),;:"\\@]+', value) or not value.isascii():
            raise MailError("INVALID_INPUT")
        if value.lower() not in {item.lower() for item in result}:
            result.append(value)
    return result


def payload_bytes(part):
    if part.get_content_type() == "message/rfc822":
        return b"\r\n".join(item.as_bytes(policy=email.policy.SMTP) for item in part.get_payload())
    return part.get_payload(decode=True) or b""


def attachment_parts(message):
    # Do not walk into attached messages: expose each original eml as one file.
    for part in message.iter_parts() if message.is_multipart() else [message]:
        if part.get_filename() or part.get_content_disposition() == "attachment" or part.get_content_type() == "message/rfc822":
            yield part
        elif part.is_multipart():
            yield from attachment_parts(part)
        elif part.get_content_maintype() != "text":
            yield part


def body_text(message):
    part = message.get_body(preferencelist=("plain", "html"))
    if part is None:
        return "", "text/plain"
    raw = payload_bytes(part)
    try:
        body = raw.decode(part.get_content_charset() or "utf-8", errors="replace")
    except LookupError:
        body = raw.decode("utf-8", errors="replace")
    return body, part.get_content_type()


class Mail:
    def __init__(self, provider, credentials):
        self.email = text(credentials.get("email", ""), 254).strip().lower()
        self.password = text(credentials.get("authorization_code", ""), 256).strip()
        domain = self.email.rsplit("@", 1)[-1]
        if not self.password or domain not in PROVIDERS.get(provider, {}) or address_list([self.email]) != [self.email]:
            raise MailError("INVALID_ACCOUNT")
        self.imap_host, self.smtp_host = PROVIDERS[provider][domain]

    @contextlib.contextmanager
    def imap(self):
        client = imaplib.IMAP4_SSL(self.imap_host, 993, ssl_context=ssl.create_default_context(), timeout=15)
        try:
            try:
                checked(client.login(self.email, self.password))
            except imaplib.IMAP4.abort:
                raise
            except imaplib.IMAP4.error:
                raise MailError("AUTH_REQUIRED") from None
            if b"ID" in client.capabilities or "ID" in client.capabilities:
                # NetEase requires a client ID before opening the inbox.
                imaplib.Commands.setdefault("ID", ("AUTH", "SELECTED"))
                checked(client._simple_command("ID", '("name" "Blade Mail" "version" "1.0.0" "vendor" "Blade")'))
            yield client
        finally:
            # LOGOUT never expunges; a failed cleanup must not hide an outcome.
            with contextlib.suppress(OSError, imaplib.IMAP4.error):
                client.logout()

    @contextlib.contextmanager
    def smtp(self):
        client = smtplib.SMTP_SSL(self.smtp_host, 465, context=ssl.create_default_context(), timeout=15)
        try:
            client.login(self.email, self.password)
            yield client
        finally:
            with contextlib.suppress(OSError, smtplib.SMTPException):
                client.quit()
            with contextlib.suppress(OSError, smtplib.SMTPException):
                client.close()

    def select(self, client, folder, readonly=True):
        checked(client.select(quoted(encode_folder(folder)), readonly=readonly))
        validity = client.response("UIDVALIDITY")[1]
        if not validity or not validity[0] or not validity[0].isdigit():
            raise MailError("MAIL_ERROR")
        return validity[0].decode()

    def reference(self, folder, validity, uid):
        data = json.dumps([self.email, folder, validity, uid], ensure_ascii=False, separators=(",", ":")).encode()
        signature = hmac.new(self.password.encode(), data, hashlib.sha256).digest()
        return base64.urlsafe_b64encode(signature + data).decode()

    def resolve(self, client, reference, readonly=True):
        try:
            raw = base64.b64decode(text(reference, 8192), altchars=b"-_", validate=True)
            signature, data = raw[:32], raw[32:]
            if not hmac.compare_digest(signature, hmac.new(self.password.encode(), data, hashlib.sha256).digest()):
                raise ValueError()
            account, folder, validity, uid = json.loads(data)
            if account != self.email or not isinstance(uid, str) or not uid.isdigit() or int(uid) < 1:
                raise ValueError()
            if self.select(client, folder, readonly) != validity:
                raise ValueError()
            return folder, uid
        except (ValueError, TypeError):
            raise MailError("STALE_REFERENCE") from None

    def verify(self):
        with self.imap() as client:
            self.select(client, "INBOX")
            move = b"MOVE" in client.capabilities or "MOVE" in client.capabilities
        with self.smtp():
            pass
        return {"status": "connected", "account": {"label": self.email}, "capabilities": {"move": move}}

    def folders(self, client):
        result = []
        for item in checked(client.list()):
            if not item:
                continue
            if isinstance(item, tuple):
                header, mailbox = item
                flags = header.split(b")", 1)[0] + b")"
                name = mailbox.decode("ascii")
            else:
                match = re.fullmatch(rb'\(([^)]*)\) (?:NIL|"(?:[^"\\]|\\.)*") (.*)', item)
                if not match:
                    raise MailError("MAIL_ERROR")
                flags, name = match[1], match[2].decode("ascii")
                if name.startswith('"') and name.endswith('"'):
                    name = re.sub(r"\\(.)", r"\1", name[1:-1])
            result.append({"folder": decode_folder(name), "flags": flags.decode("ascii"), "selectable": b"\\noselect" not in flags.lower()})
        return {"folders": result}

    def search(self, client, args):
        folder = args.get("folder", "INBOX")
        validity = self.select(client, folder)
        criteria = ["UNSEEN" if args.get("unread_only", False) else "ALL"]
        literals = []
        for key, field in (("keyword", "TEXT"), ("sender", "FROM"), ("subject", "SUBJECT")):
            if args.get(key):
                value = text(args[key], 200)
                if value.isascii():
                    criteria.extend([field, quoted(value)])
                else:
                    literals.append((field, value.encode("utf-8")))
        if args.get("message_id_header"):
            value = text(args["message_id_header"], 998)
            if value.isascii():
                criteria.extend(["HEADER", "Message-ID", quoted(value)])
            else:
                literals.append(("HEADER Message-ID", value.encode("utf-8")))
        for key, field in (("since", "SINCE"), ("before", "BEFORE")):
            if args.get(key):
                date = datetime.date.fromisoformat(args[key])
                month = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")[date.month - 1]
                criteria.extend([field, f"{date.day:02d}-{month}-{date.year}"])
        uids = search_uids(client, criteria, literals)
        limit, offset = args.get("limit", 10), args.get("offset", 0)
        if type(limit) is not int or not 1 <= limit <= 50 or type(offset) is not int or not 0 <= offset <= 100000:
            raise MailError("INVALID_INPUT")
        rows = []
        for raw_uid in uids[offset:offset + limit]:
            uid = raw_uid.decode("ascii")
            if not uid.isdigit():
                raise MailError("MAIL_ERROR")
            data = checked(client.uid("FETCH", uid, "(UID FLAGS BODY.PEEK[HEADER.FIELDS (FROM TO CC SUBJECT DATE MESSAGE-ID)]<0.16384>)"))
            for entry in data:
                if isinstance(entry, tuple):
                    message = BytesParser(policy=email.policy.default).parsebytes(entry[1])
                    rows.append({"id": self.reference(folder, validity, uid), **self.summary(message), "read": b"\\Seen" in entry[0]})
                    break
        return {"messages": rows, "total": len(uids), "next_offset": offset + limit if offset + limit < len(uids) else None}

    @staticmethod
    def summary(message):
        return {key.replace("-", "_"): str(message.get(key, "")) for key in ("from", "to", "cc", "subject", "date", "message-id")}

    def get(self, client, reference):
        _, uid = self.resolve(client, reference)
        data = checked(client.uid("FETCH", uid, "(RFC822.SIZE)"))
        size = re.search(rb"RFC822.SIZE (\d+)", b" ".join(item for item in data if isinstance(item, bytes)))
        if not size:
            raise MailError("NOT_FOUND")
        if int(size[1]) > MAX_MAIL:
            raise MailError("TOO_LARGE")
        data = checked(client.uid("FETCH", uid, f"(BODY.PEEK[]<0.{MAX_MAIL + 1}>)"))
        for item in data:
            if isinstance(item, tuple):
                if len(item[1]) > MAX_MAIL:
                    raise MailError("TOO_LARGE")
                return BytesParser(policy=email.policy.default).parsebytes(item[1])
        raise MailError("NOT_FOUND")

    def send(self, args, original=None, mode="send"):
        message = EmailMessage(policy=email.policy.SMTP)
        subject, to, cc = args.get("subject", ""), args.get("to", []), args.get("cc", [])
        if mode == "reply":
            to = [address for _, address in email.utils.getaddresses(original.get_all("reply-to") or original.get_all("from", []))]
            cc = []
            if args.get("reply_all", False):
                cc = [address for _, address in email.utils.getaddresses(original.get_all("to", []) + original.get_all("cc", []))]
                cc = [address for address in cc if address.lower() not in {self.email, *(value.lower() for value in to)}]
            subject = str(original.get("subject", ""))
            subject = subject if subject.lower().startswith("re:") else "Re: " + subject
            original_id = str(original.get("message-id", ""))
            if original_id:
                message["In-Reply-To"] = text(original_id)
                refs = str(original.get("references", ""))
                # Fold long references while retaining the direct parent.
                message["References"] = " ".join((refs + " " + original_id).split()[-20:])
        elif mode == "forward" and not subject:
            subject = "Fwd: " + str(original.get("subject", ""))
        to, cc, bcc = address_list(to), address_list(cc), address_list(args.get("bcc", []))
        if not to:
            raise MailError("INVALID_INPUT")
        recipients = list(dict.fromkeys(to + cc + bcc))
        if len(recipients) > 50:
            raise MailError("INVALID_INPUT")
        message["From"], message["To"], message["Subject"] = self.email, ", ".join(to), text(subject)
        if cc:
            message["Cc"] = ", ".join(cc)
        message["Date"] = email.utils.formatdate(localtime=False)
        message["Message-ID"] = email.utils.make_msgid(domain=self.email.split("@", 1)[1])
        body = args.get("body")
        if not isinstance(body, str) or len(body) > 200000:
            raise MailError("INVALID_INPUT")
        message.set_content(body)
        files, total = args.get("attachments", []), 0
        if not isinstance(files, list) or len(files) > 10:
            raise MailError("INVALID_INPUT")
        for filename in files:
            path = Path(text(filename, 4096)).expanduser()
            if not path.is_absolute() or not path.is_file():
                raise MailError("FILE_ERROR")
            with path.open("rb") as handle:
                data = handle.read(MAX_ATTACHMENTS - total + 1)
            total += len(data)
            if total > MAX_ATTACHMENTS:
                raise MailError("TOO_LARGE")
            mime = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
            main, sub = mime.split("/", 1)
            message.add_attachment(data, maintype=main, subtype=sub, filename=path.name)
        if mode == "forward":
            message.add_attachment(original, filename="original.eml")
        if len(message.as_bytes()) > MAX_MAIL:
            raise MailError("TOO_LARGE")
        with self.smtp() as client:
            try:
                refused = client.send_message(message, from_addr=self.email, to_addrs=recipients)
            except smtplib.SMTPRecipientsRefused:
                raise MailError("RECIPIENTS_REFUSED") from None
            except (smtplib.SMTPSenderRefused, smtplib.SMTPDataError):
                raise MailError("SEND_REJECTED") from None
            except (OSError, smtplib.SMTPException):
                raise MailError("OUTCOME_UNKNOWN", message_id_header=message["Message-ID"]) from None
        return {"status": "partially_submitted" if refused else "submitted", "message_id_header": message["Message-ID"],
                "accepted": [address for address in recipients if address not in refused],
                "rejected": [{"email": address, "code": code} for address, (code, _) in refused.items()],
                "note": "仅 accepted 地址已被邮件服务器接收，勿向这些地址重复发送；实际送达以回执或退信为准。已发送副本是否保存取决于邮箱服务及设置"}

    def run(self, name, args):
        if name in ("connection_connect", "connection_verify"):
            return self.verify()
        if name == "connection_disconnect":
            return {"status": "disconnected"}
        if name == "message_send":
            return self.send(args)
        with self.imap() as client:
            if name == "folders_list":
                return self.folders(client)
            if name == "messages_search":
                return self.search(client, args)
            if name == "message_mark_read":
                _, uid = self.resolve(client, args["id"], readonly=False)
                if type(args["read"]) is not bool:
                    raise MailError("INVALID_INPUT")
                checked(client.uid("STORE", uid, "+FLAGS.SILENT" if args["read"] else "-FLAGS.SILENT", "(\\Seen)"))
                return {"status": "updated", "read": args["read"]}
            if name == "message_move":
                if b"MOVE" not in client.capabilities and "MOVE" not in client.capabilities:
                    raise MailError("MOVE_UNSUPPORTED")
                _, uid = self.resolve(client, args["id"], readonly=False)
                checked(client.uid("MOVE", uid, quoted(encode_folder(args["destination_folder"]))))
                return {"status": "moved", "note": "原邮件引用已失效，请重新查询目标文件夹"}
            message = self.get(client, args["id"])
        if name == "message_get":
            body, mime = body_text(message)
            return {"id": args["id"], **self.summary(message), "body": body[:MAX_BODY], "body_type": mime,
                    "body_truncated": len(body) > MAX_BODY,
                    "attachments": [{"index": i, "filename": str(part.get_filename() or "attachment"), "content_type": part.get_content_type(),
                                     "size": len(payload_bytes(part))} for i, part in enumerate(attachment_parts(message))]}
        if name == "attachment_download":
            parts = list(attachment_parts(message))
            index = args["attachment"]
            if type(index) is not int or not 0 <= index < len(parts):
                raise MailError("NOT_FOUND")
            path = Path(text(args["destination"], 4096)).expanduser()
            if not path.is_absolute():
                raise MailError("FILE_ERROR")
            data = payload_bytes(parts[index])
            with path.open("xb") as handle:
                try:
                    handle.write(data)
                except OSError:
                    path.unlink(missing_ok=True)
                    raise
            return {"path": str(path), "size": len(data)}
        if name in ("message_reply", "message_forward"):
            return self.send(args, message, "reply" if name == "message_reply" else "forward")
        raise MailError("INVALID_INPUT")


MESSAGES = {
    "INVALID_ACCOUNT": "请填写此品牌支持的完整邮箱地址与客户端授权码（不是网页登录密码）",
    "INVALID_INPUT": "参数无效，请核对邮箱地址、日期、邮件引用或文件路径",
    "AUTH_REQUIRED": "邮箱授权失败或已失效，请确认已开启收发服务，并重新填写客户端授权码",
    "MAIL_ERROR": "邮箱未能完成操作，请检查客户端服务是否开启或受到邮箱安全策略限制",
    "UNREACHABLE": "暂时无法连接邮箱服务，请稍后重试",
    "STALE_REFERENCE": "邮件引用属于其他账号或已失效，请在当前连接重新查询邮件",
    "NOT_FOUND": "邮件或附件已不存在，请重新查询",
    "TOO_LARGE": "邮件超过 25 MiB 或上传附件总计超过 15 MiB，请缩小附件或到网页版处理",
    "FILE_ERROR": "无法读写附件，请检查沙盒文件路径及访问权限",
    "FILE_EXISTS": "目标文件已存在，请选择新的保存路径",
    "RECIPIENTS_REFUSED": "收件人均被邮箱服务器拒绝，请核对地址及发信权限",
    "SEND_REJECTED": "邮箱服务器已拒绝发送，请核对发信权限、内容和附件",
    "OUTCOME_UNKNOWN": "邮件发送结果未知，请按 Message-ID 核对网页版发信记录或向收件人核实；查不到已发送副本也不能证明未发送，勿直接重复发送",
    "MOVE_UNSUPPORTED": "此邮箱服务器不支持安全移动邮件，请到网页版处理",
}


def failure(code, **details):
    message = MESSAGES[code]
    result = {"isError": True, "content": [{"type": "text", "text": message}], "structuredContent": {"code": code, "message": message, **details}}
    if code == "AUTH_REQUIRED":
        result["_meta"] = {NS + "auth": {"status": "login_required"}}
    return result


def dispatch(provider, message):
    method, params = message.get("method"), message.get("params") or {}
    if not isinstance(params, dict):
        return failure("INVALID_INPUT")
    if method == "initialize":
        return {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": provider, "version": "1.0.0"}}
    if method == "ping":
        return {}
    if method == "tools/list":
        return {"tools": TOOLS}
    if method != "tools/call":
        return None
    try:
        name = params.get("name")
        if name not in {tool["name"] for tool in TOOLS}:
            raise MailError("INVALID_INPUT")
        meta, args = params.get("_meta") or {}, params.get("arguments") or {}
        if not isinstance(meta, dict) or not isinstance(args, dict):
            raise MailError("INVALID_INPUT")
        credentials = meta.get(NS + "credentials", {})
        if not isinstance(credentials, dict):
            raise MailError("INVALID_INPUT")
        data = Mail(provider, credentials).run(name, args)
        return {"content": [{"type": "text", "text": json.dumps(data, ensure_ascii=False)}], "structuredContent": data}
    except MailError as exc:
        return failure(exc.code, **exc.details)
    except smtplib.SMTPAuthenticationError:
        return failure("AUTH_REQUIRED")
    except FileExistsError:
        return failure("FILE_EXISTS")
    except (FileNotFoundError, PermissionError, IsADirectoryError):
        return failure("FILE_ERROR")
    except (OSError, imaplib.IMAP4.abort, smtplib.SMTPServerDisconnected):
        return failure("UNREACHABLE")
    except (imaplib.IMAP4.error, smtplib.SMTPException):
        return failure("MAIL_ERROR")
    except (ValueError, TypeError, KeyError, IndexError, UnicodeError, email.errors.MessageError):
        return failure("INVALID_INPUT")


def main():
    provider = sys.argv[1]
    if provider not in PROVIDERS:
        raise SystemExit("Unknown mail provider")
    for line in sys.stdin:
        try:
            message = json.loads(line)
            if not isinstance(message, dict) or "id" not in message:
                continue
            result = dispatch(provider, message)
            reply = {"jsonrpc": "2.0", "id": message["id"]}
            if result is None:
                reply["error"] = {"code": -32601, "message": "Unsupported method"}
            else:
                reply["result"] = result
            print(json.dumps(reply, ensure_ascii=False), flush=True)
        except (ValueError, TypeError, KeyError):
            # Input contains private per-call credentials. Never log it.
            continue


if __name__ == "__main__":
    main()
