# 内置连接器

每个子目录是完整连接器包，name 与目录名一致。包随现有 builtin 镜像路径发布，无需 BH 安装。用户生成包放在沙盒 `$HOME/.blade/connectors/<name>/`，与同名内置包使用不同标识。

ERPNext 不再作为内置连接器预装。原示例包仅保留为 [测试夹具](../../tests/fixtures/connectors/erpnext)，用于验证包发现、认证和生成器保存，不参与内置连接器发现。

包契约以 [解析器](../../ba/internal/host/sessionmcp/connector_contract.go) 为准，来源隔离见 [拆分设计](../../docs/specs/261017-connector-pr-split/design.md)。
