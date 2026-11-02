"""对外访问域名的开关与 URL 拼装。

整套服务默认**没有域名**：``BLADE_APP_DOMAIN`` 不设时,``app_domain()`` 返回 None,
沙盒预览通过 BA 平台侧预览端口访问；已发布应用仍使用独立上线地址。

设了(例如 ``app.localhost`` 或 ``https://app.example.com``)才启用域名模式。
不写 scheme 时默认生成 HTTP 地址,写了 ``https://`` 时生成 HTTPS 地址。两类地址:
    沙盒开发端口   {port}-{session_id}-test.<BLADE_APP_DOMAIN>
    已发布应用     {short_id}.<发布域> / {product_name}-{short_id}.<发布域>
发布域由 ``BLADE_PUBLISHED_APP_DOMAIN`` 单独指定,不设时回退到 ``BLADE_APP_DOMAIN``。
**平台服务(agent/hub/os/oauth…)可以和应用共用同一个域**:``is_app_host`` 认的是上面
两种地址的形态,不是"只要是子域就算应用",所以 ``agent.<域>`` 这样的固定服务子域不会
被当成应用页面。预览只有作者本人能进,可以和平台同一个可注册域;已发布应用给所有人
访问,建议放到独立可注册域(如 ``bladeai.site``)让浏览器的 site 隔离替平台挡住
cookie 与 CSRF。
两种 URL 都由 nginx 按最左标签转发到 server 的反代路由(见 docker/nginx/app-localhost.conf
与 routes/session_port_proxy.py)。product_name 只是装饰前缀,路由只认 short_id。
"""

from __future__ import annotations

import os
import re
from urllib.parse import quote, urlsplit, urlunsplit

_ENV_KEY = "BLADE_APP_DOMAIN"
_PUBLISHED_ENV_KEY = "BLADE_PUBLISHED_APP_DOMAIN"
_SLUG_UNSAFE_RE = re.compile(r"[^a-z0-9]+")
_BARE_DOMAIN_RE = re.compile(r"[a-z0-9.-]+(:[0-9]{1,5})?")
_MAX_SLUG_LENGTH = 30

SHORT_ID_LENGTH = 8
SHORT_ID_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
_SHORT_ID_RE = re.compile(r"[0-9a-z]{%d}" % SHORT_ID_LENGTH)
_SANDBOX_LABEL_RE = re.compile(r"([0-9]{1,5})-.+-test")


def _parse_domain(value: str) -> tuple[str, str] | None:
    value = value.strip().lower().rstrip("/")
    if not value:
        return None
    if "://" in value:
        try:
            parsed = urlsplit(value)
        except ValueError:
            return None
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.netloc
            or parsed.username is not None
            or parsed.path
            or parsed.query
            or parsed.fragment
        ):
            return None
        scheme, host = parsed.scheme, parsed.netloc
    else:
        scheme, host = "http", value
    if not _BARE_DOMAIN_RE.fullmatch(host):
        return None
    if ":" in host and not 1 <= int(host.rsplit(":", 1)[1]) <= 65535:
        return None
    return scheme, host.strip(".")


def _domain_config() -> tuple[str, str] | None:
    return _parse_domain(os.environ.get(_ENV_KEY, ""))


def _published_domain_config() -> tuple[str, str] | None:
    raw = os.environ.get(_PUBLISHED_ENV_KEY, "")
    if raw.strip():
        return _parse_domain(raw)
    return _domain_config()


def app_domain() -> str | None:
    """沙盒预览用的对外域名后缀;未配置(默认)时返回 None。"""
    config = _domain_config()
    return config[1] if config is not None else None


def app_scheme() -> str | None:
    """沙盒预览域名的 URL scheme;未配置域名时返回 None。"""
    config = _domain_config()
    return config[0] if config is not None else None


def published_app_domain() -> str | None:
    """已发布应用的对外域名后缀;``BLADE_PUBLISHED_APP_DOMAIN`` 未设时回退预览域,
    两个都没配返回 None。"""
    config = _published_domain_config()
    return config[1] if config is not None else None


def published_app_scheme() -> str | None:
    config = _published_domain_config()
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


def is_short_id(value: str) -> bool:
    """``value`` 是不是一枚合法 short_id。"""
    return _SHORT_ID_RE.fullmatch((value or "").strip().lower()) is not None


def _is_app_label(label: str) -> bool:
    """最左标签是不是 sandbox_port_url / published_app_url 生成出来的。

    两种形态:``{port}-{session_id}-test`` 和 ``{product_name}-{short_id}`` / ``{short_id}``。
    已发布应用只按最后一个 ``-`` 段路由(product_name 只是装饰前缀,见
    routes/session_port_proxy.py),所以这里也只看那一段是不是 short_id。
    """
    sandbox = _SANDBOX_LABEL_RE.fullmatch(label)
    if sandbox is not None and 1 <= int(sandbox.group(1)) <= 65535:
        return True
    return is_short_id(label.rsplit("-", 1)[-1])


def is_app_host(hostname: str) -> bool:
    """``hostname`` 是不是一个用户产出的应用页面所在的主机名。

    未配置域名时恒为 False。判据是**地址形态**,不是"只要挂在应用域下面就算":必须是
    应用域的真子域(``x.<域名>``,域名本身不算),且最左标签是 ``sandbox_port_url`` 或
    ``published_app_url`` 生成得出来的那两种形状。平台服务(``agent``/``hub``/``os``/
    ``oauth``…)和应用共用同一个域时,固定服务子域不长这个形状,因此不会被误判成应用
    ——它们要能正常登录,这一点必须成立。

    这是"这个请求来自用户产出的应用页面"的唯一判据,鉴权闸门和 Origin 守卫都用它。
    认不出的子域按平台站处理是安全的:能真正取到应用内容的主机名只有上面两种形状,
    别的标签在反代路由上根本解析不出会话端口或 short_id。
    """
    host = (hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    label = host.split(".", 1)[0]
    if not _is_app_label(label):
        return False
    for domain in (app_domain(), published_app_domain()):
        if domain is None:
            continue
        domain_host = domain.split(":", 1)[0]
        if host.endswith(f".{domain_host}"):
            return True
    return False


def is_app_address(value: str) -> bool:
    """Recognize application domains and the platform's root preview ports."""
    if is_app_host(host_from_header(value)):
        return True
    try:
        parsed = urlsplit(value if "://" in value else "//" + value)
        return bool(parsed.hostname and parsed.port is not None and 21000 <= parsed.port <= 25000)
    except ValueError:
        return False


def _slug(name: str) -> str:
    slug = _SLUG_UNSAFE_RE.sub("-", str(name or "").strip().lower()).strip("-")
    slug = slug[:_MAX_SLUG_LENGTH].strip("-")
    return slug


def sandbox_preview_origin(request_origin: str = "") -> str:
    from .service_endpoints import public_service_url

    origin = os.environ.get("BLADE_PUBLIC_API_URL", "").strip().rstrip("/")
    if not origin:
        origin = (public_service_url("agent") or request_origin).rstrip("/")
    parsed = urlsplit(origin)
    if origin and (parsed.scheme not in {"http", "https"} or not parsed.netloc or parsed.username or parsed.query or parsed.fragment):
        return ""
    return origin


def sandbox_port_url(port: int, session_id: str, *, request_origin: str = "") -> str | None:
    """Build an app-domain or platform root-port URL without a path prefix."""
    domain = app_domain()
    if domain is None:
        if os.environ.get("BLADE_SANDBOX_CLUSTER_URL") or os.environ.get("BLADE_SERVICE_SANDBOX_URL"):
            # A remote sandbox's published port is not a port on the BA host.
            # Keep preview traffic on the authenticated, placement-aware BA route.
            origin = urlsplit(sandbox_preview_origin(request_origin))
            if not origin.hostname:
                return None
            host = f"[{origin.hostname}]" if ":" in origin.hostname else origin.hostname
            # The platform-side listener must serve the same browser protocol.
            # HTTPS readiness is checked by the existing Go lease endpoint.
            return urlunsplit((origin.scheme, f"{host}:{port}", "/", "", ""))
        return None
    scheme = app_scheme() or "http"
    return f"{scheme}://{port}-{session_id}-test.{domain}"


def sandbox_port_preview_url(
    port: int, session_id: str, preview_path: str, *, request_origin: str = ""
) -> str:
    """Return the browser URL for a registered sandbox preview path."""
    path = preview_path or "/"
    base = sandbox_port_url(port, session_id, request_origin=request_origin)
    if base is not None:
        return f"{base.rstrip('/')}/{path.lstrip('/')}"
    return f"http://{{HOST}}:{port}{path}"


def sandbox_port_from_host(hostname: str) -> int | None:
    """sandbox_port_url 的逆:从对外域名主机名 ``{port}-{session_id}-test.<域名>`` 里
    解析出沙盒宿主端口。未配置域名、或主机名不是这个形态时返回 None——用来识别
    ``blade ui --url <access_url> --preview`` 传进来的域名地址,换算回真正要登记的
    沙盒端口(URL 里那个 :81 是 nginx 端口,不是沙盒端口)。"""
    domain = app_domain()
    if domain is None:
        return None
    domain_host = domain.split(":", 1)[0]
    suffix = f"-test.{domain_host}"
    host = (hostname or "").strip().lower()
    if not host.endswith(suffix):
        return None
    label = host[: -len(suffix)]
    port_str = label.split("-", 1)[0]
    if not port_str.isdigit():
        return None
    port = int(port_str)
    return port if 1 <= port <= 65535 else None


def is_sandbox_port_gateway_url(value: str | None, *, request_origin: str = "") -> bool:
    """实际访问 URL 是否经过沙盒端口的域名网关。"""
    return sandbox_port_from_url(value, request_origin=request_origin) is not None


def sandbox_port_from_url(value: str | None, *, request_origin: str = "") -> int | None:
    """Recognize the domain gateway or BA's authenticated preview path."""
    if not value:
        return None
    domain_port = sandbox_port_from_host(host_from_header(value))
    if domain_port is not None:
        return domain_port
    try:
        parsed = urlsplit(value)
        public = urlsplit(sandbox_preview_origin(request_origin))
    except ValueError:
        return None
    if (os.environ.get("BLADE_SANDBOX_CLUSTER_URL") or os.environ.get("BLADE_SERVICE_SANDBOX_URL")) and parsed.netloc and parsed.hostname == public.hostname and parsed.scheme == public.scheme:
        try:
            port = parsed.port
        except ValueError:
            return None
        if port is not None and 21000 <= port <= 25000 and parsed.username is None:
            return port
    if parsed.netloc and (parsed.scheme, parsed.netloc) != (public.scheme, public.netloc):
        return None
    prefix = public.path.rstrip("/")
    match = re.fullmatch(re.escape(prefix) + r"/proxy/[^/]+/([0-9]{1,5})(?:/.*)?", parsed.path)
    if match:
        port = int(match[1])
        return port if 21000 <= port <= 25000 else None
    return None


def sandbox_port_local_path(value: str, session_id: str, port: int, *, request_origin: str = "") -> str:
    """Remove the BA gateway prefix before storing or probing the app path."""
    parsed = urlsplit(value)
    if parsed.netloc and parsed.port == port:
        return parsed.path or "/"
    if sandbox_port_from_host(parsed.hostname or "") is None and sandbox_port_from_url(value, request_origin=request_origin) is not None:
        public = urlsplit(sandbox_preview_origin(request_origin))
        prefix = f"{public.path.rstrip('/')}/proxy/{quote(session_id, safe='')}/{port}"
        if parsed.path == prefix or parsed.path.startswith(prefix + "/"):
            return parsed.path[len(prefix):] or "/"
        raise ValueError("preview URL belongs to another session")
    return parsed.path or "/"


def published_app_url(product_name: str, short_id: str) -> str | None:
    """已发布应用的对外访问地址;未配置域名或缺 short_id 时返回 None。"""
    domain = published_app_domain()
    if domain is None or not short_id:
        return None
    scheme = published_app_scheme() or "http"
    label = _slug(product_name)
    host_label = f"{label}-{short_id}" if label else short_id
    return f"{scheme}://{host_label}.{domain}"
