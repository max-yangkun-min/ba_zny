# 技术设计

## 架构概览

问题的可靠判定点是数据库结构升级，而不是运行时目录探测：

- 1.0.35 的 `sessions` 表没有 `workspace_path` 列，所有带用户身份的 Session 都按
  `/root/智能助手工作空间/<session-id>` 工作。
- 当前版本创建 Session 时会写入默认 `workspace_path`；Session 加入 Project 时又会按
  当前语义显式清空该值，让 Project 路径接管。
- 因此，只有“列首次出现”的瞬间能准确区分 1.0.35 历史数据和当前版本主动保留的空值。

升级时为所有带非空 `user_id` 的既有 Session 回填旧路径。现有 `SessionManager` 的路径
优先级为执行路径、Session 路径、Project 路径；完成回填后，历史 Session 会自然继续使用
旧路径，无需增加运行时兼容分支。

```mermaid
flowchart TD
    A[打开数据库] --> B{workspace_path 列是否已存在}
    B -- 是 --> C[保持全部现有值]
    B -- 否 --> D[新增 workspace_path 列]
    D --> E{历史 Session 是否有非空 user_id}
    E -- 是 --> F[写入旧 Session workspace 路径]
    E -- 否 --> G[保持 NULL]
    F --> H[继续其余 schema 升级]
    G --> H
```

## 技术栈与选型

- SQLite 兼容入口：`ensure_sqlite_legacy_columns()`。在读取旧表列集合后记录
  `workspace_path` 是否缺失，仅在本次确实新增该列时执行回填。
- PostgreSQL 兼容入口：Alembic 修订 `d3e4f5a6b7c8`。在新增列之后、迁移其他字段之前
  执行集合更新。
- 路径规则复用容器内既有常量语义：固定前缀 `/root/智能助手工作空间/` 加 Session ID。
- 不采用运行时 Git origin、目录存在性或文件内容作为识别信号。这些信号在生产数据中
  只覆盖部分历史 Project Session，不能证明来源版本。

## 数据库设计

不新增表或字段。升级时执行如下数据变换：

```text
前提：升级前 sessions 表没有 workspace_path 列
条件：user_id IS NOT NULL AND user_id != ''
结果：workspace_path = '/root/智能助手工作空间/' + id
```

SQLite 直接使用字符串拼接运算符；Alembic 使用 SQLAlchemy 表达式生成与方言兼容的
更新语句。该更新只发生在列首次加入时，因此不会覆盖当前版本中有意清空的值。

## API 设计

本改动不新增或修改 API。Session API 返回的 `workspace_path` 会自然反映迁移后的历史
路径。

## 测试策略

1. 构造没有 `workspace_path` 列的 1.0.35 风格 SQLite 表，验证带用户身份的独立 Session
   与 Project Session 都回填旧路径。
2. 验证空 `user_id` 和 `NULL user_id` 不回填。
3. 反复打开升级后的数据库，验证结果幂等。
4. 构造已经有 `workspace_path` 列且值为 `NULL` 的当前版本数据库，验证启动时不回填，
   保护 Project 接管 workspace 的当前语义。
5. 直接执行目标 Alembic 修订的升级逻辑，验证 PostgreSQL 路径所用的数据更新表达式在
   SQLite 测试数据库中也产生预期结果。
6. 运行 Session migration 定向测试、schema 测试、静态检查和 Python 回归测试。

## 安全考虑

- 迁移只更新数据库路径字段，不操作用户文件，失败时由现有数据库事务回滚。
- 路径公式与 1.0.35 运行时公式一致，不引入外部输入、网络访问或命令执行。
- 不读取 workspace 内容或 Git 配置，避免升级过程接触用户业务文件。
- 不新增环境变量或部署开关，避免不同部署产生不一致的兼容结果。

## 不在本设计范围内

- 不把历史文件复制到 Project workspace。
- 不合并 Session workspace 与 Project workspace 的内容。
- 不修复升级前已经被人工移动或删除的文件。
- 不改变升级后新建 Session 和 Project 的 workspace 选择规则。
