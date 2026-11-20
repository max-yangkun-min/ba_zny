"""Tell the agent which runtime facts need checking after a history import."""

from blade_agent.host.prompting.registry import PromptRegistry
from blade_agent.host.prompting.types import (
    Absent,
    ContextLoadContext,
    ContextSource,
    ContextValue,
    Present,
)


async def load_imported_history(context: ContextLoadContext):
    if not context.imported_history:
        return Absent()
    return Present(
        ContextValue(
            content=(
                "当前会话属于导入后的新项目副本。旧对话可用来理解项目背景，"
                "以下信息以当前运行时和实际检查为准：\n"
                "- 当前用户、项目 ID、会话 ID 和工作区路径。\n"
                "- 部署状态、访问地址、端口、`--url-name` 和应用市场上架状态。"
                "导入后默认未部署，用 `blade app deploy status` 查询。\n"
                "- 沙盒进程、预览端口、PocketBase 或其他本地数据、浏览器标签与登录态。\n"
                "- 工作区文件与依赖。导出会剔除 `.git`、`node_modules`、`.venv`、"
                "`pb_data` 等内容，以当前磁盘为准。\n"
                "- 外部凭据、环境变量与连接器。"
            ),
            source=ContextSource(kind="imported-history", form="diff", key="imported-history"),
            display={"title": "导入项目说明"},
        )
    )


def register_imported_history(registry: PromptRegistry) -> None:
    registry.context(
        name="imported-history",
        order=380,
        load=load_imported_history,
        update_format="diff",
    )
