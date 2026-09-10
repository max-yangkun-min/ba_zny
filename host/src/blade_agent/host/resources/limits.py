"""插件 / 工作流 / Hook 运行时全部上限——唯一定义处(bh 设计文档 §4)。"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Limits:
    download_zip_bytes: int = 50 * 1024 * 1024
    unpacked_bytes: int = 200 * 1024 * 1024
    files_per_package: int = 500
    account_resources_per_kind: int = 12
    mcp_servers_per_plugin: int = 6
    hook_entries_per_package: int = 32
    hook_manifest_bytes: int = 256 * 1024  # hook.json 上限:每轮 chat 都要同步解析它
    workflow_manifest_bytes: int = 256 * 1024  # workflow.json 同理:列表/发现都同步解析
    mcp_manifest_bytes: int = 256 * 1024  # mcp.json 同理:安装投影时同步解析
    marker_bytes: int = 64 * 1024  # .resource.json 在沙盒可写树里,list() 每次同步解析
    skill_read_bytes: int = 256 * 1024  # 插件投影 SKILL.md 的就绪检查上限
    # 插件配置：schema 与用户钥匙串文件都在沙盒可写树上，读之前先封顶。
    plugin_config_schema_bytes: int = 256 * 1024
    plugin_config_bytes: int = 256 * 1024
    plugin_icon_bytes: int = 256 * 1024
    plugin_display_name_chars: int = 64
    hook_timeout_max: float = 300.0
    hook_event_budget_seconds: float = 300.0
    hook_payload_bytes: int = 96 * 1024
    hook_output_bytes: int = 128 * 1024
    workflow_timeout_seconds: float = 3600.0
    workflow_forks_concurrent: int = 8
    workflow_forks_total: int = 500
    workflow_env_value_bytes: int = 64 * 1024
    workflow_events_per_run: int = 2000  # 一次运行最多向前端推的步骤/日志事件数(沙盒 stdout 不可信,防刷屏)
    workflow_event_text_bytes: int = 4 * 1024  # 单条步骤描述/日志文本上限(沙盒来的内容)
    sync_debounce_seconds: float = 5.0
    sync_backoff_max_seconds: float = 300.0


LIMITS = Limits()
