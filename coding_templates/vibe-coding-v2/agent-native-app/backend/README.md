# FastAPI Backend

一个简单的 FastAPI 后端模板，展示分层结构与 SQLite 持久化示例。

## 项目结构

```text
backend/
├── app.py                # 主应用文件
├── apis/                 # API 路由层（只处理 HTTP）
│   ├── __init__.py
│   └── demo.py
├── schemas/              # 请求/响应协议模型（Pydantic）
│   ├── __init__.py
│   └── demo.py
├── use_cases/            # 应用编排层
│   ├── __init__.py
│   └── demo_use_cases.py
├── services/             # 业务规则层
│   ├── __init__.py
│   └── demo_service.py
├── repositories/         # 数据访问层（SQLite）
│   ├── __init__.py
│   └── demo_repository.py
├── models/               # 领域模型（无框架依赖）
│   ├── __init__.py
│   └── demo.py
├── data/                 # SQLite 数据文件目录
├── pyproject.toml
└── README.md
```

## 分层约束

- `apis` 只处理 HTTP 协议，不写业务逻辑。
- `use_cases` 负责编排单个业务动作。
- `services` 写业务规则，不依赖 FastAPI。
- `repositories` 负责数据访问，不承载业务判断。
- `models` 放领域对象，`schemas` 放接口出入参。

## SQLite 机制

- 默认数据库文件：`backend/data/demo.sqlite3`
- 可通过环境变量覆盖路径：`DEMO_DB_PATH=/path/to/demo.sqlite3`
- 首次访问会自动建表并写入演示种子数据。

## 运行与排障

- 安装依赖：`pip install -r requirements.txt`。
- 启动服务：`python -m uvicorn app:app --port 5001 --host 0.0.0.0`。
- 启动失败时查看当天日志：`backend/logs/server-YYYYMMDD.log`。
- 默认依赖已包含 `python-multipart`，可直接支持 `multipart/form-data` 表单与文件上传接口。

## API 端点

- `GET /` - 根路径
- `GET /health` - 健康检查
- `GET /api/v1/demo/items` - 获取演示条目列表
- `GET /api/v1/demo/items/{item_id}` - 获取指定演示条目
