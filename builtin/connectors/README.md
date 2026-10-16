# 内置连接器

每个子目录是完整连接器包，name 与目录名一致。包随现有 builtin 镜像路径发布，无需 BH 安装。用户生成包放在沙盒 `$HOME/.blade/connectors/<name>/`，与同名内置包使用不同标识。

本 PR 仅提供包契约、发现与私有快照。用户连接 API 和首页/聊天管理入口由后续依赖 PR 接入，尚不属于本层提供的能力。

内置 ERPNext 声明密码登录、查询采购订单和创建待办；包内没有固定站点或账号。包契约以 [解析器](../../ba/internal/host/sessionmcp/connector_contract.go) 为准，来源隔离见 [拆分设计](../../docs/specs/261017-connector-pr-split/design.md)。
