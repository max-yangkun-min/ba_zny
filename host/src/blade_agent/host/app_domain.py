"""对外访问域名的开关与 URL 拼装。

整套服务默认**没有域名**：``BLADE_APP_DOMAIN`` 不设时,``app_domain()`` 返回 None,
调用方维持原有行为({HOST}:port / 裸 service_url),离线断网部署无感。

设了(例如 ``app.localhost``)才启用域名模式。此时两类地址共用同一个域名后缀:
    沙盒开发端口   {port}-{session_id}-test.<域名>
    已发布应用     {product_name}-{short_id}.<域名>
两种 URL 都由 nginx 按最左标签转发到 server 的反代路由(见 docker/nginx/app-localhost.conf
与 routes/session_port_proxy.py)。product_name 只是装饰前缀,路由只认 short_id。
"""

from __future__ import annotations

import os
import re

_ENV_KEY = "BLADE_APP_DOMAIN"
# 拼进主机名标签的装饰性 product_name:只留主机名安全字符,其余(空格/中文/符号)折成连字符。
_SLUG_UNSAFE_RE = re.compile(r"[^a-z0-9]+")
_MAX_SLUG_LENGTH = 30
_FALLBACK_SLUG = "app"


def app_domain() -> str | None:
    """当前配置的对外域名后缀;未配置(默认)时返回 None。"""
    value = os.environ.get(_ENV_KEY, "").strip().lower().strip(".")
    return value or None


def _slug(name: str) -> str:
    slug = _SLUG_UNSAFE_RE.sub("-", str(name or "").strip().lower()).strip("-")
    slug = slug[:_MAX_SLUG_LENGTH].strip("-")
    return slug or _FALLBACK_SLUG


def sandbox_port_url(port: int, session_id: str) -> str | None:
    """沙盒开发端口的对外访问地址;未配置域名时返回 None(调用方回退旧行为)。"""
    domain = app_domain()
    if domain is None:
        return None
    return f"http://{port}-{session_id}-test.{domain}"


def published_app_url(product_name: str, short_id: str) -> str | None:
    """已发布应用的对外访问地址;未配置域名或缺 short_id 时返回 None。"""
    domain = app_domain()
    if domain is None or not short_id:
        return None
    return f"http://{_slug(product_name)}-{short_id}.{domain}"
