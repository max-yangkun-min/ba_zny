"""用分享凭据读取反馈附件。

反馈图片和反馈页都要求登录，沙盒里的智能体、外部消息接收方没有 cookie，拿到的
链接必然 401。这里给一个**只认分享凭据**的只读入口：凭据自证"能读这张图"，
请求里不需要、也不允许带账号身份。

刻意不做的事：

- 不走 ``deps.get_current_auth`` / ``auth_setup.authenticate_request``：
  那条链路会把凭据解成账号 token，正是分享凭据要避免的。
- 不读 cookie，也不读 ``Authorization``：凭据是唯一依据。这样"分享凭据 + 账号
  身份"不会产生任何权限叠加，也不会因为浏览器里恰好登录了别人而读到别的图。
- 失败一律 404，不区分"凭据无效"与"附件不存在"：细分只会变成探测信号。
"""

from __future__ import annotations

from fastapi import APIRouter, HTTPException
from fastapi.responses import FileResponse

from blade_agent.server import feedback_share
from blade_agent.server.feedback_store import FeedbackError

from .feedback import _store

share_router = APIRouter(prefix="/api/feedback/share", tags=["feedback"])

#: 响应可以沿用的最大时长上限，避免把很长的有效期原样写进缓存头。
_MAX_CACHE_SECONDS = 3600


def _key() -> bytes:
    from ..service_auth import _load_or_create_key

    return _load_or_create_key()


def _not_found() -> HTTPException:
    return HTTPException(404, "链接无效或已过期")


@share_router.get("/{credential}")
def read_shared_attachment(credential: str) -> FileResponse:
    """凭据本身既是身份也是授权范围。"""
    if not feedback_share.is_share_credential(credential):
        raise _not_found()
    target = feedback_share.resolve(credential, key=_key())
    if target is None:
        raise _not_found()
    store = _store()
    try:
        attachment, path = store.get_attachment(target.thread_id, target.attachment_id)
    except FeedbackError as error:
        # 附件被删、反馈被删、文件丢了：一律按"链接不可用"处理。
        raise _not_found() from error
    remaining = feedback_share.remaining_seconds(credential, key=_key())
    return FileResponse(
        path,
        media_type=attachment.mime,
        headers={
            "Content-Disposition": "inline",
            "X-Content-Type-Options": "nosniff",
            # 分享凭据只读且会过期，可以让浏览器缓存到期时间与凭据一致。
            "Cache-Control": f"private, max-age={min(remaining, _MAX_CACHE_SECONDS)}",
        },
    )
