# 数据库 URL 中的百分号

关联 #3294。Alembic 的 ConfigParser 会解释百分号，而 SQLAlchemy 的数据库 URL 和 SQLite 工作区目录都允许百分号。两处写入 sqlalchemy.url 的入口统一转义为 %%；读取仍返回原 URL，不改变迁移、事务、跨 worker 准备或数据库锁。

验证百分号目录下空库、旧库引导和再次启动，检查 schema 无漂移与数据不变；检查编码 URL 配置往返不变。本次不改数据库 schema、部署配置或 ready 标记。
