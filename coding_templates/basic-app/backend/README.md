# FastAPI Backend

一个简单的FastAPI后端项目，包含基本的API结构和业务逻辑层。

## 项目结构

```
backend/
├── app.py              # 主应用文件
├── apis/               # API路由
│   ├── __init__.py     # 路由注册
│   └── users.py        # 用户相关API
├── services/           # 业务逻辑层
│   ├── __init__.py
│   └── user_service.py # 用户服务
├── pyproject.toml      # 项目配置
└── README.md          # 项目说明
```

## 安装依赖

```bash
python -m pip install -r requirements.txt
```

## 运行项目

```bash
python -m uvicorn app:app --reload
```

## API文档

启动服务后，可以访问以下地址查看API文档：

- Swagger UI: http://localhost:8000/docs
- ReDoc: http://localhost:8000/redoc
- OpenAPI JSON: http://localhost:8000/openapi.json

## API端点

- `GET /` - 根路径
- `GET /health` - 健康检查
- `GET /api/v1/users/` - 获取所有用户
- `POST /api/v1/users/` - 创建新用户
- `GET /api/v1/users/{user_id}` - 获取指定用户 
