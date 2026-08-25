"""对外访问域名的开关与 URL 拼装。

整套服务默认**没有域名**：``BLADE_APP_DOMAIN`` 不设时,``app_domain()`` 返回 None,
调用方维持原有行为({HOST}:port / 裸 service_url),离线断网部署无感。

设了(例如 ``app.localhost`` 或 ``https://app.example.com``)才启用域名模式。
不写 scheme 时默认生成 HTTP 地址,写了 ``https://`` 时生成 HTTPS 地址。此时
两类地址共用同一个域名后缀:
    沙盒开发端口   {port}-{session_id}-test.<域名>
    已发布应用     {short_id}.<域名> / {product_name}-{short_id}.<域名>
两种 URL 都由 nginx 按最左标签转发到 server 的反代路由(见 docker/nginx/app-localhost.conf
与 routes/session_port_proxy.py)。product_name 只是装饰前缀,路由只认 short_id。
"""

from __future__ import annotations

import os
import re
from urllib.parse import urlsplit

_ENV_KEY = "BLADE_APP_DOMAIN"
# 拼进主机名标签的装饰性 product_name:只留主机名安全字符,其余(空格/中文/符号)折成连字符。
_SLUG_UNSAFE_RE = re.compile(r"[^a-z0-9]+")
_MAX_SLUG_LENGTH = 30


def _domain_config() -> tuple[str, str] | None:
    value = os.environ.get(_ENV_KEY, "").strip().lower().rstrip("/")
    if not value:
        return None
    if "://" in value:
        parsed = urlsplit(value)
        if parsed.scheme not in {"http", "https"} or not parsed.netloc:
            return None
        return parsed.scheme, parsed.netloc.strip(".")
    return "http", value.strip(".")


def app_domain() -> str | None:
    """当前配置的对外域名后缀;未配置(默认)时返回 None。"""
    config = _domain_config()
    return config[1] if config is not None else None


def app_scheme() -> str | None:
    """当前配置的对外域名 URL scheme;未配置域名时返回 None。"""
    config = _domain_config()
    return config[0] if config is not None else None


def host_from_header(value: str) -> str:
    """从 ``Host`` 头或 ``Origin`` 里取主机名(去端口、小写);解析不了返回空串。"""
    raw = (value or "").strip()
    if "://" not in raw:
        raw = f"//{raw}"
    try:
        return (urlsplit(raw).hostname or "").lower()
    except ValueError:
        return ""


def is_app_host(hostname: str) -> bool:
    """``hostname`` 是不是应用域(沙盒预览或已发布应用)下的子域。

    未配置域名时恒为 False。只认真正的子域(``x.<域名>``),域名本身和别的域都不算。
    这是"这个请求来自用户产出的应用页面"的唯一判据,鉴权闸门和 Origin 守卫都用它。
    """
    domain = app_domain()
    if domain is None:
        return False
    domain_host = domain.split(":", 1)[0]
    host = (hostname or "").strip().lower().rstrip(".")
    return host.endswith(f".{domain_host}")


def _slug(name: str) -> str:
    slug = _SLUG_UNSAFE_RE.sub("-", str(name or "").strip().lower()).strip("-")
    slug = slug[:_MAX_SLUG_LENGTH].strip("-")
    return slug


def sandbox_port_url(port: int, session_id: str) -> str | None:
    """沙盒开发端口的对外访问地址;未配置域名时返回 None(调用方回退旧行为)。"""
    domain = app_domain()
    if domain is None:
        return None
    scheme = app_scheme() or "http"
    return f"{scheme}://{port}-{session_id}-test.{domain}"


def sandbox_port_from_host(hostname: str) -> int | None:
    """sandbox_port_url 的逆:从对外域名主机名 ``{port}-{session_id}-test.<域名>`` 里
    解析出沙盒宿主端口。未配置域名、或主机名不是这个形态时返回 None——用来识别
    ``blade ui --url <access_url> --preview`` 传进来的域名地址,换算回真正要登记的
    沙盒端口(URL 里那个 :81 是 nginx 端口,不是沙盒端口)。"""
    domain = app_domain()
    if domain is None:
        return None
    domain_host = domain.split(":", 1)[0]  # 去掉可能带的 :端口,只留主机名
    suffix = f"-test.{domain_host}"
    host = (hostname or "").strip().lower()
    if not host.endswith(suffix):
        return None
    label = host[: -len(suffix)]  # {port}-{session_id}
    port_str = label.split("-", 1)[0]
    if not port_str.isdigit():
        return None
    port = int(port_str)
    return port if 1 <= port <= 65535 else None


def published_app_url(product_name: str, short_id: str) -> str | None:
    """已发布应用的对外访问地址;未配置域名或缺 short_id 时返回 None。"""
    domain = app_domain()
    if domain is None or not short_id:
        return None
    scheme = app_scheme() or "http"
    label = _slug(product_name)
    host_label = f"{label}-{short_id}" if label else short_id
    return f"{scheme}://{host_label}.{domain}"
