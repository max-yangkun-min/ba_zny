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
    access_scheme: str = ""
    access_host: str = ""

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
            "sandbox": {
                "access_scheme": first_port.access_scheme if first_port else "",
                "hostname": first_port.access_host if first_port else "",
                "ports": [
                    {
                        "port": port.port,
                        "container_port": port.container_port,
                        "host_port": port.host_port,
                        "access_url": port.access_url,
                    }
                    for port in self.sandbox_ports
                ],
            },
        }


def compile_template(source: str, *, name: str) -> jinja2.Template:
    template = _ENV.from_string(source)
    template.name = name
    return template


def render(template: jinja2.Template, ctx: SolutionRenderContext) -> str:
    return template.render(**ctx.as_mapping())
