"""Fail-closed gateway auth and durable Beijing-day quota (no token cache)."""

import os
from contextlib import contextmanager
import json
import sqlite3
import uuid
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo
from urllib.request import Request, urlopen
from urllib.error import HTTPError


class SecurityError(Exception):
    def __init__(self, message, status=401):
        super().__init__(message)
        self.status = status


def authenticate(headers):
    # Authorization 优先；X-Gapup-Auth 为备用鉴权头（部署在平台域名网关之后时，
    # 平台网关可能改写/清理 Authorization，自定义头不受影响，作为纵深防御）。
    token = headers.get("Authorization") or headers.get("X-Gapup-Auth")
    if not token:
        raise SecurityError("请先登录")
    url = "http://127.0.0.1:21031/api/auth/me"
    try:
        with urlopen(
            Request(
                url,
                headers={"Authorization": token, "Content-Type": "application/json"},
                method="GET",
            ),
            timeout=10,
        ) as r:
            user = json.load(r)["record"]
    except HTTPError:
        raise SecurityError("登录已失效或账号被禁用")
    except Exception:
        raise SecurityError("认证服务暂不可用", 503)
    if user.get("disabled") or user.get("role") not in ("user", "admin"):
        raise SecurityError("账号不可用", 403)
    return user


class Quota:
    def __init__(self, path=None):
        self.path = path or os.environ.get(
            "GAPUP_QUOTA_DB",
            str(Path(__file__).resolve().parent.parent / "data" / "user_quota.sqlite3"),
        )
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        with self.connect() as c:
            c.execute(
                "CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, user TEXT NOT NULL, day TEXT NOT NULL, state TEXT NOT NULL)"
            )
            c.execute("CREATE INDEX IF NOT EXISTS runs_user_day ON runs(user,day)")
        os.chmod(self.path, 0o600)

    @contextmanager
    def connect(self):
        connection = sqlite3.connect(self.path, timeout=30)
        try:
            with connection:
                yield connection
        finally:
            connection.close()

    @staticmethod
    def day():
        return datetime.now(ZoneInfo("Asia/Shanghai")).date().isoformat()

    def status(self, user):
        day = self.day()
        with self.connect() as c:
            used, pending = c.execute(
                "SELECT SUM(state='done'),SUM(state='pending') FROM runs WHERE user=? AND day=?",
                (user["id"], day),
            ).fetchone()
        limit = int(user.get("daily_limit", 3))
        used = used or 0
        pending = pending or 0
        return {
            "date": day,
            "timezone": "Asia/Shanghai",
            "daily_limit": limit,
            "used": used,
            "pending": pending,
            "remaining": max(0, limit - used - pending),
        }

    def usage(self):
        day = self.day()
        with self.connect() as c:
            rows = c.execute(
                "SELECT user,SUM(state='done'),SUM(state='pending') FROM runs WHERE day=? GROUP BY user",
                (day,),
            ).fetchall()
        return {
            "date": day,
            "users": {
                uid: {"used": used, "pending": pending} for uid, used, pending in rows
            },
        }

    def reserve(self, user):
        day = self.day()
        rid = uuid.uuid4().hex
        with self.connect() as c:
            c.execute("BEGIN IMMEDIATE")
            n, used = c.execute(
                "SELECT COUNT(*),SUM(state='done') FROM runs WHERE user=? AND day=?",
                (user["id"], day),
            ).fetchone()
            limit = int(user.get("daily_limit", 3))
            if n >= limit:
                message = (
                    "今日推荐次数已用完，次数将于北京时间明日零点重置"
                    if (used or 0) >= limit
                    else "推荐正在执行，剩余额度已占用，请等待执行完成后再试"
                )
                raise SecurityError(message, 429)
            c.execute(
                "INSERT INTO runs VALUES (?,?,?,'pending')", (rid, user["id"], day)
            )
        return rid

    def finish(self, rid, success):
        with self.connect() as c:
            if success:
                c.execute(
                    "UPDATE runs SET state='done' WHERE id=? AND state='pending'",
                    (rid,),
                )
            else:
                c.execute("DELETE FROM runs WHERE id=? AND state='pending'", (rid,))


def install(handler):
    """Wrap all gateway paths; HTTP methods outside GET/POST remain unsupported."""
    original_get, original_post, original_json = (
        handler.do_GET,
        handler.do_POST,
        handler._json,
    )
    quota = Quota()
    handler._analysis_quota = quota

    def emit(self, obj, code=200):
        rid = getattr(self, "_quota_run", None)
        if rid:
            success = (
                code == 200
                and isinstance(obj, dict)
                and not obj.get("error")
                and not obj.get("data_insufficient")
                and (
                    isinstance(obj.get("shortlist"), list)
                    or isinstance(obj.get("decision_picks"), list)
                )
            )
            # Validate serialization before charging (matches gateway strict JSON).
            if success:
                try:
                    json.dumps(obj, allow_nan=False)
                except Exception:
                    success = False
            quota.finish(rid, success)
            self._quota_run = None
        return original_json(self, obj, code)

    def dispatch(self, post=False):
        self._quota_run = None
        path = self.path.split("?")[0].rstrip("/")
        try:
            if path == "/health" and not post:
                return original_get(self)
            self.user = authenticate(self.headers)
            if path == "/api/gap-up/quota" and not post:
                return self._json(quota.status(self.user))
            if path == "/api/gap-up/quota/usage" and not post:
                if self.user["role"] != "admin":
                    raise SecurityError("仅管理员可查看用户推荐次数", 403)
                return self._json(quota.usage())
            if (
                post
                and (
                    path.startswith("/api/gap-up/tdx/")
                    or path.startswith("/api/gap-up/rules-config")
                )
            ) or path in ("/api/gap-up/rules-config/reset", "/api/gap-up/tdx/config"):
                if self.user["role"] != "admin":
                    raise SecurityError("仅管理员可配置", 403)
            if not post and path == "/api/gap-up/rules-config/reset":
                return self._json({"error": "请使用POST重置"}, 405)
            if not post and path == "/api/gap-up/pool-analyze":
                self._quota_run = quota.reserve(self.user)
            return original_post(self) if post else original_get(self)
        except SecurityError as e:
            return self._json({"error": str(e)}, e.status)
        finally:
            if self._quota_run:
                quota.finish(self._quota_run, False)
                self._quota_run = None

    handler._json = emit
    handler.do_GET = lambda self: dispatch(self, False)
    handler.do_POST = lambda self: dispatch(self, True)
