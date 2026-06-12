"""浏览器插件远程控制通道。

用户在浏览器中安装 Blade 插件并用 API key 连接后，智能体可通过
``blade browser`` 命令（REST ``/api/browser/*``）控制已绑定到会话的页面。
设计文档见 ``docs/specs/260611-browser-extension-control/``。
"""

from .manager import BrowserChannelError, BrowserChannelManager

__all__ = ["BrowserChannelError", "BrowserChannelManager"]
