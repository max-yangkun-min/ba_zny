"""User-facing errors for requests to Blade Hub."""

import httpx


class SkillUseError(Exception):
    status_code = 400


class SkillHubError(SkillUseError):
    def __init__(self, status_code: int, message: str) -> None:
        self.status_code = status_code
        super().__init__(message)

    @classmethod
    def from_request(cls, error: httpx.HTTPError) -> "SkillHubError":
        if isinstance(error, httpx.TimeoutException):
            return cls(504, "Blade Hub 请求超时，请稍后重试")
        if isinstance(error, httpx.HTTPStatusError):
            status = error.response.status_code
            if status == 401:
                return cls(401, "Blade Hub 身份验证失败，请重新登录后重试")
            if status == 403:
                return cls(403, "Blade Hub 拒绝访问，请检查技能权限")
            if status == 404:
                return cls(404, "Blade Hub 中没有找到请求的技能或资源")
            if status == 429:
                return cls(429, "Blade Hub 请求过于频繁，请稍后重试")
            return cls(502, f"Blade Hub 请求失败（HTTP {status}）")
        return cls(502, "无法连接 Blade Hub，请检查网络或稍后重试")
