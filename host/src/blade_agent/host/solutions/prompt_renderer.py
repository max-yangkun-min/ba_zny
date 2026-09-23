"""Jinja2 prompt rendering for solutions."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any

import jinja2


_ENV = jinja2.Environment(
    loader=jinja2.BaseLoader(),
    autoescape=False,
    undefined=jinja2.StrictUndefined,
    keep_trailing_newline=True,
)


@dataclass(frozen=True, slots=True)
class PortMapping:
    container_port: int
    host_port: int
    access_url: str = ""
    via_gateway: bool = False
    access_scheme: str = ""
    access_host: str = ""
    state: str = "available"
    command: str = ""

    @property
    def port(self) -> int:
        return self.host_port


@dataclass(frozen=True, slots=True)
class SolutionRenderContext:
    workspace_dir: str
    current_date: str
    user_email: str = ""
    user_name: str = ""
    session_id: str = ""
    solution_id: str = ""
    solution_name: str = ""
    solution_version: str = ""
    mode_id: str = ""
    mode_name: str = ""
    sandbox_ports: tuple[PortMapping, ...] = ()
    is_child_agent: bool = False

    def as_mapping(self) -> dict[str, Any]:
        first_port = self.sandbox_ports[0] if self.sandbox_ports else None
        return {
            "workspace_dir": self.workspace_dir,
            "current_date": self.current_date,
            "user": {"email": self.user_email, "name": self.user_name},
            "session": {"id": self.session_id},
            "solution": {
                "id": self.solution_id,
                "name": self.solution_name,
                "version": self.solution_version,
            },
            "mode": {"id": self.mode_id, "name": self.mode_name},
            "agent": {"is_child": self.is_child_agent},
            "sandbox": {
                "access_scheme": first_port.access_scheme if first_port else "",
                "hostname": first_port.access_host if first_port else "",
                "ports": [
                    {
                        "port": port.port,
                        "container_port": port.container_port,
                        "host_port": port.host_port,
                        "access_url": port.access_url,
                        "via_gateway": port.via_gateway,
                        "state": port.state,
                        "command": port.command,
                    }
                    for port in self.sandbox_ports
                ],
            },
        }


def compile_template(source: str, *, name: str) -> jinja2.Template:
    # 提示词模板写错是方案包的内容问题,和 solution.yaml 字段非法同类。统一转成
    # SolutionLoadError,调用方才能把它和权限/IO 这类环境故障区分开。
    try:
        template = _ENV.from_string(source)
    except jinja2.TemplateSyntaxError as exc:
        from .manifest import SolutionLoadError

        raise SolutionLoadError(
            f"failed to parse template {name}: line {exc.lineno}: {exc.message}"
        ) from exc
    template.name = name
    return template


def render(template: jinja2.Template, ctx: SolutionRenderContext) -> str:
    return template.render(**ctx.as_mapping())
