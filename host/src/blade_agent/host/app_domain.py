"""对外访问域名的开关与 URL 拼装。

整套服务默认**没有域名**：``BLADE_APP_DOMAIN`` 不设时,``app_domain()`` 返回 None,
调用方维持原有行为({HOST}:port / 裸 service_url),离线断网部署无感。

设了(例如 ``app.localhost`` 或 ``https://app.example.com``)才启用域名模式。
不写 scheme 时默认生成 HTTP 地址,写了 ``https://`` 时生成 HTTPS 地址。两类地址:
    沙盒开发端口   {port}-{session_id}-test.<BLADE_APP_DOMAIN>
    已发布应用     {short_id}.<发布域> / {product_name}-{short_id}.<发布域>
发布域由 ``BLADE_PUBLISHED_APP_DOMAIN`` 单独指定,不设时回退到 ``BLADE_APP_DOMAIN``。
**两个域下面只能有用户产出的应用,不能挂任何平台服务**(agent/hub/os/oauth 都不行):
子域一律按"应用页面"处理——剥 cookie、只放行登录路径——平台站放进去就登不上了。——
预览只有作者本人能进,可以和平台同一个可注册域;已发布应用给所有人访问,建议放到独立
可注册域(如 ``bladeai.site``)让浏览器的 site 隔离替平台挡住 cookie 与 CSRF。
两种 URL 都由 nginx 按最左标签转发到 server 的反代路由(见 docker/nginx/app-localhost.conf
与 routes/session_port_proxy.py)。product_name 只是装饰前缀,路由只认 short_id。
"""

from __future__ import annotations

import os
import re
from urllib.parse import urlsplit

_ENV_KEY = "BLADE_APP_DOMAIN"
_PUBLISHED_ENV_KEY = "BLADE_PUBLISHED_APP_DOMAIN"
# 拼进主机名标签的装饰性 product_name:只留主机名安全字符,其余(空格/中文/符号)折成连字符。
_SLUG_UNSAFE_RE = re.compile(r"[^a-z0-9]+")
_BARE_DOMAIN_RE = re.compile(r"[a-z0-9.-]+(:[0-9]{1,5})?")
_MAX_SLUG_LENGTH = 30


def _parse_domain(value: str) -> tuple[str, str] | None:
    value = value.strip().lower().rstrip("/")
    if not value:
        return None
    if "://" in value:
        try:
            parsed = urlsplit(value)
        except ValueError:
            return None
        # 只接受 scheme://主机[:端口];userinfo、路径、查询串一律拒绝,不然拼出来的
        # 子域地址会被浏览器当成"凭据@主机",落不到通配路由上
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
    # 主机名(可带 :端口)之外的写法不算域名。"https:/x.site" 这种写错的值不能放过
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
        # 显式设了就只认它:写错了(比如 scheme 拼错)宁可让发布域失效,也不能静默退回
        # 预览域——那会把本该隔离的已发布应用又放回平台同站,而管理员毫无察觉。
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


def is_app_host(hostname: str) -> bool:
    """``hostname`` 是不是应用域(沙盒预览或已发布应用)下的子域。

    未配置域名时恒为 False。只认真正的子域(``x.<域名>``),域名本身和别的域都不算。
    这是"这个请求来自用户产出的应用页面"的唯一判据,鉴权闸门和 Origin 守卫都用它。
    """
    host = (hostname or "").strip().lower().rstrip(".")
    if not host:
        return False
    for domain in (app_domain(), published_app_domain()):
        if domain is None:
            continue
        domain_host = domain.split(":", 1)[0]
        if host.endswith(f".{domain_host}"):
            return True
    return False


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


def sandbox_port_preview_url(
    port: int, session_id: str, preview_path: str
) -> str:
    """Return the browser URL for a registered sandbox preview path."""
    path = preview_path or "/"
    base = sandbox_port_url(port, session_id)
    if base is not None:
        return f"{base}{path}"
    return f"http://{{HOST}}:{port}{path}"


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
    domain = published_app_domain()
    if domain is None or not short_id:
        return None
    scheme = published_app_scheme() or "http"
    label = _slug(product_name)
    host_label = f"{label}-{short_id}" if label else short_id
    return f"{scheme}://{host_label}.{domain}"
