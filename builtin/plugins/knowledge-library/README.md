# 内置知识库

随 BA 交付并默认提供，无需商店安装。资料仍属于当前部署的 Hub，沿用账号权限及原有库，不迁移或复制数据。左侧「知识库」提供我的库、市场和管理页面，文档解析、PDF/OCR、索引与网盘同步继续由 Hub 完成。

插件的 `server.py` 拥有 Hub 管理适配和 MCP 工具。平台显式注册这一内置来源，通过现有 Go dispatcher 和内部服务鉴权桥接调用 Python 适配器，不扫描任意本地插件或启动额外进程。普通商店插件不受影响，同名商店包不能覆盖它。

对话中通过 @ 选择知识库；库名称和检索范围使用标准 plugin refs，检索结果使用 evidence 原文快照。`list_documents` 支持 `offset`/`limit` 列举文档；满页时继续读取下一页，不把第一页 200 份当作库总量。管理页会自动读取全部页。智能体可搜索、分页阅读文档、从会话文件或网盘导入、查看索引状态以及管理库。上传后先查看文档状态，不因 HTTP 请求返回就宣称索引完成。

设计和验收：[恢复内置知识库](../../../docs/specs/261029-builtin-knowledge-library/design.md)。

修改工具参数后运行 `uv run python builtin/plugins/knowledge-library/server.py` 更新 `tools.json`；回归检查会核对生成目录与插件定义一致。Go 本地发现工具，普通聊天初始化不回调 Python；只有实际 Hub 操作走适配器。
