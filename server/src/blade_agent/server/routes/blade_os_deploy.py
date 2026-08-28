"""软件工厂 → blade-os 的 compose 部署 REST 路由。

deploy skill 在沙盒容器里用现成的 ``$BLADE_API_URL``/``$BLADE_API_TOKEN``
(会话级凭证)回调这里；server 端再用它私有的 ``BLADE_OS_SERVICE_TOKEN``
转发给 blade-os。沙盒本身从不接触 blade-os 的 service token——见
``blade_agent.services.blade_os_client``。
"""

from __future__ import annotations

import logging
import random

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, StrictInt

from blade_agent.host.deploy.manager import DEPLOY_PORT_END, DEPLOY_PORT_START, _is_port_available
from blade_agent.host.llm.config import EngineConfig
from blade_agent.server.auth import AuthenticatedUser
from blade_agent.server.deps import get_current_auth, get_publish_service
from blade_agent.services.app_publish import (
    BladeOsDeployNotFoundError,
    BladeOsUnreachableError,
    BladeOsUpstreamError,
    DeployComposeParams,
    PublishError,
    PublishProjectRequiredError,
    PublishService,
)

router = APIRouter(prefix="/api/deploy-to-os", tags=["deploy-to-os"])
logger = logging.getLogger(__name__)

_ACTIONS = {"stop", "start", "retry"}


class ComposeParams(BaseModel):
    """blade-cli 参数化上线用的结构化输入(见 DeployComposeParams)——deploy
    skill 不再手写 docker-compose.yaml/meta.yaml,改成把这几个字段随
    /api/deploy-to-os 一起提交,由服务端在打包时现生成这两个文件。

    container_port/host_port 用 StrictInt 而不是普通 int:Python 里 bool 是
    int 的子类,Pydantic 非严格模式的 int 字段会把 True/False 悄悄转成 1/0,
    等传到 DeployComposeParams.__post_init__ 时已经是普通 int,那里专门写的
    isinstance(port, bool) 校验永远看不到 bool 值,直接连 REST 打进来的畸形
    请求会用端口 1 生成一次部署,而不是被拒绝（Codex review 指出的真实
    问题)。"""

    container_port: StrictInt
    host_port: StrictInt
    build_context: str = ".."
    dockerfile: str = "deploy/Dockerfile"
    command: str | None = None
    environment: dict[str, str] = {}
    persist_container_path: str | None = None
    health_check_path: str = "/"

    def to_params(self) -> DeployComposeParams:
        return DeployComposeParams(
            container_port=self.container_port,
            host_port=self.host_port,
            build_context=self.build_context,
            dockerfile=self.dockerfile,
            command=self.command,
            environment=dict(self.environment),
            persist_container_path=self.persist_container_path,
            health_check_path=self.health_check_path,
        )


class DeployToOSRequest(BaseModel):
    session_id: str
    # 可选:不传就由服务端取当前软件工厂项目的名字兜底(见
    # PublishService.deploy_to_blade_os)——应用身份判定只认 project_id,
    # app_name 只影响展示名字/访问统计,不需要 agent 现场想一个名字。
    app_name: str | None = None
    app_dir: str | None = None
    working_dir: str | None = None
    title: str | None = None
    # 上线时从 blade-os 受控图标库里挑的图标(docs/specs/260728-market-auto-icons
    # 的图标选择扩展)——都不传就是不指定,blade-os 那边自动生成兜底图标。
    icon_name: str | None = None
    icon_background: str | None = None
    # 对外访问域名里的英文短名。只影响 app-{name}-{short_id}.<domain> 的装饰段,
    # 不影响中文展示名(title)。
    url_name: str | None = None
    # 必填:唯一支持的上线路径,不采信项目目录里可能存在的
    # deploy/docker-compose.yaml/meta.yaml,服务端现生成。手写 compose 的旧流程
    # 已经彻底去掉,不再是"可选,不给就退回旧流程"。
    compose: ComposeParams


class ChangeIconRequest(BaseModel):
    icon_name: str
    icon_background: str


def _http_error(exc: PublishError) -> HTTPException:
    # 三态区分放在字符串匹配之前:网络抖动/blade-os 自身问题不该跟"真的没有
    # 部署记录"用同一个 404,那会诱导 agent 把连不上误判成部署失败去重新 up。
    if isinstance(exc, BladeOsUnreachableError):
        return HTTPException(status_code=503, detail=str(exc))
    if isinstance(exc, BladeOsUpstreamError):
        return HTTPException(status_code=502, detail=str(exc))
    if isinstance(exc, PublishProjectRequiredError):
        return HTTPException(status_code=422, detail=str(exc))
    if isinstance(exc, BladeOsDeployNotFoundError):
        return HTTPException(status_code=404, detail=str(exc))
    message = str(exc)
    status_code = 403 if "无权" in message else 400
    if "不存在" in message or "尚未部署" in message or "未找到" in message:
        status_code = 404
    return HTTPException(status_code=status_code, detail=message)


def _unexpected_error(action: str, exc: Exception) -> HTTPException:
    logger.exception("deploy-to-os %s failed", action)
    message = str(exc).strip() or exc.__class__.__name__
    return HTTPException(status_code=500, detail=f"{action}失败：{message}")


@router.post("")
async def deploy_to_os(
    body: DeployToOSRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.deploy_to_blade_os(
            session_id=body.session_id,
            user_id=auth.user_id,
            app_name=body.app_name,
            app_dir=body.app_dir,
            working_dir=body.working_dir,
            title=body.title,
            username=auth.username,
            icon_name=body.icon_name,
            icon_background=body.icon_background,
            url_name=body.url_name,
            compose_params=body.compose.to_params(),
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("部署到 Blade OS", exc) from exc


@router.get("/allocate-port")
async def allocate_deploy_port(
    start: int = Query(DEPLOY_PORT_START, ge=1, le=65535),
    end: int = Query(DEPLOY_PORT_END, ge=1, le=65535),
    _auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, int]:
    """在 [start, end] 里挑一个当前真的能 bind 的宿主端口,给 deploy skill 生成
    docker-compose.yaml 之前用——不用再靠 agent 自己瞎猜端口号、撞了再改。

    这里跟老版 ``blade deploy`` CLI(``DeployManager``)复用同一份探测逻辑
    ``_is_port_available``:真做 socket bind 测试,不是查数据库/内存记录。server
    进程(box-ba)本身是 host 网络模式,直接坐在宿主机网络栈上——跟 blade-os 实际
    发布容器端口时用的是同一台机器,这里测出来的结果才是准的(blade-os、
    blade-agent、blade-hub 本来就部署在同一台机器上,不存在"测的是另一台机器"
    这个问题)。

    路由必须写在 ``/{session_id}`` 之前——不然 "allocate-port" 会被当成
    session_id 吃掉。
    """
    if start > end:
        raise HTTPException(status_code=422, detail="start 不能大于 end")
    candidates = list(range(start, end + 1))
    random.shuffle(candidates)  # 打乱顺序,减少并发下都挑中同一个口的概率
    for port in candidates:
        if _is_port_available(port):
            return {"port": port}
    raise HTTPException(status_code=409, detail=f"[{start}, {end}] 范围内没有可用端口")


@router.get("/sandbox-image")
async def get_sandbox_image(
    _auth: AuthenticatedUser = Depends(get_current_auth),
) -> dict[str, str]:
    """当前配置的沙盒镜像标签——deploy skill 生成 Dockerfile 时直接 ``FROM`` 这个,
    不用另外拉 node:xx/python:xx 这类通用运行时镜像。

    这个镜像本来就是跑会话沙盒用的,启动会话就得先有它——跟 blade-os 共享同一台
    宿主机的 docker socket(生产部署模板如此),在这台机器上必然已经缓存,离线/内网
    隔离环境下 build 这一步不需要额外联网。里面已经装好 Node/Python 等常见运行时。

    路由必须写在 ``/{session_id}`` 之前——不然 "sandbox-image" 会被当成
    session_id 吃掉。
    """
    return {"image": EngineConfig().sandbox_image}


@router.get("/search-icons")
async def search_deploy_to_os_icons(
    category: str | None = Query(default=None),
    _auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
) -> dict:
    """从 Blade OS 受控图标库里浏览图标——部署时挑一个语义贴切的图标用,取代
    把整份图标名单硬编码进 deploy skill 提示词的做法(见 SKILL.md 第 5 步)。
    按 category 返回该分类下全部图标(带 tags),不传就是全量;不做任何语义
    打分/关键词匹配,选哪个是调用方(执行部署任务的 LLM)自己的判断。

    跟 ``/allocate-port``/``/sandbox-image`` 一样,路由必须写在 ``/{session_id}``
    之前——不然 "search-icons" 会被当成 session_id 吃掉。不像图标相关的其它端点
    (``change_deploy_to_os_icon``),这里跟具体部署会话无关,不需要归属校验。
    """
    # 临时排查日志:确认部署流程真的走到了这个新端点,而不是 LLM 绕开
    # search-icons 直接凭记忆传 --icon-name(跟 deploy_to_blade_os/
    # change_blade_os_icon 里新加的"提交了什么 icon_name"日志一起看)。
    logger.info("search-icons called: category=%r", category)
    try:
        result = await service.search_icons(category=category)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("检索图标", exc) from exc
    names = [r.get("name") for r in result.get("results", [])] if isinstance(result, dict) else []
    logger.info("search-icons results: category=%r count=%d names=%s", category, len(names), names)
    return result


@router.get("/{session_id}")
async def get_deploy_to_os(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_blade_os_deploy(session_id=session_id, user_id=auth.user_id)
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("查询 Blade OS 部署状态", exc) from exc


@router.get("/{session_id}/logs")
async def get_deploy_to_os_logs(
    session_id: str,
    tail: int = 200,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.get_blade_os_deploy_logs(
            session_id=session_id, user_id=auth.user_id, tail=tail,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("获取 Blade OS 部署日志", exc) from exc


@router.post("/{session_id}/{action}")
async def deploy_to_os_action(
    session_id: str,
    action: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    if action not in _ACTIONS:
        raise HTTPException(status_code=404, detail="unsupported action")
    try:
        return await service.blade_os_deploy_action(
            session_id=session_id, user_id=auth.user_id, action=action,
            username=auth.username,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error(f"{action} Blade OS 部署", exc) from exc


@router.patch("/{session_id}/icon")
async def change_deploy_to_os_icon(
    session_id: str,
    body: ChangeIconRequest,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    """事后单独换图标(docs/specs/260728-market-auto-icons 的图标选择/上传扩展
    新增能力)——不需要重新走一遍 ``deploy.sh up`` 整个重新部署。跟下面
    ``/{session_id}/{action}``(POST)是不同的 HTTP method,不存在路由匹配顺序
    冲突问题。"""
    try:
        return await service.change_blade_os_icon(
            session_id=session_id,
            user_id=auth.user_id,
            icon_name=body.icon_name,
            icon_background=body.icon_background,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("更换图标", exc) from exc


@router.delete("/{session_id}")
async def delete_deploy_to_os(
    session_id: str,
    auth: AuthenticatedUser = Depends(get_current_auth),
    service: PublishService = Depends(get_publish_service),
):
    try:
        return await service.blade_os_deploy_action(
            session_id=session_id, user_id=auth.user_id, action="delete",
            username=auth.username,
        )
    except PublishError as exc:
        raise _http_error(exc) from exc
    except Exception as exc:
        raise _unexpected_error("拆除 Blade OS 部署", exc) from exc
