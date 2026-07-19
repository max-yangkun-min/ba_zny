# 技术设计

> 本文档的模型白名单语义已由
> [`260719-model-catalog-resolution`](../260719-model-catalog-resolution/design.md)
> 替代，仅保留为历史设计记录，不作为兼容依据。

## 架构概览

模型服务配置采用“一份连接，多条模型”的结构。管理员维护全局服务连接，模型配置只描述模型自身能力。运行时把全局连接与每条模型配置组合成现有 `EngineConfig`，因此不需要改动 LLM 客户端和会话模型选择链路。

```mermaid
flowchart LR
    A["全局服务连接"] --> C["运行时配置组合"]
    B1["模型 A"] --> C
    B2["模型 B"] --> C
    C --> D1["模型 A 的 LLMProfile"]
    C --> D2["模型 B 的 LLMProfile"]
```

## 数据结构

持久化版本升级为 v3：

```json
{
  "version": 3,
  "service": {
    "base_url": "https://example.com/v1",
    "api_key": "secret",
    "thinking_request_format": "auto"
  },
  "default_config_id": "model-config-id",
  "models": [
    {
      "id": "model-config-id",
      "config": {
        "model": "model-a",
        "context_window": 128000,
        "supports_vision": true
      }
    }
  ]
}
```

读取 v2 多配置数据时，以 `default_config_id` 对应配置的连接字段作为全局连接；所有模型保留名称、上下文上限和图片能力，并统一组合该连接。下一次保存时写为 v3。

内存中的 `RuntimeModelConfigSet` 继续保存已经组合完成的 `EngineConfig` 列表，新增服务一致性校验，保证所有模型使用相同的 `base_url`、`api_key` 和 `thinking_request_format`。

## 管理 API

保留 `/api/admin/model-config` 路由前缀：

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/admin/model-config` | 读取服务连接、模型列表和默认模型 |
| PUT | `/api/admin/model-config/service` | 保存全局服务连接并热更新所有模型 |
| POST | `/api/admin/model-config/candidates` | 使用表单中的服务连接测试并获取模型 |
| POST | `/api/admin/model-config` | 新建模型配置 |
| PUT | `/api/admin/model-config/{id}` | 更新模型能力配置 |
| DELETE | `/api/admin/model-config/{id}` | 删除模型配置 |
| PUT | `/api/admin/model-config/{id}/default` | 设置默认模型 |
| POST | `/api/admin/model-config/detect-context-window` | 使用已保存连接检测模型上下文上限 |
| POST | `/api/admin/model-config/test` | 使用已保存连接测试指定模型推理 |

集合响应结构为：

```json
{
  "service": {
    "name": "OpenRouter",
    "base_url": "https://openrouter.ai/api/v1",
    "api_key_configured": true,
    "thinking_request_format": "auto",
    "effective_thinking_request_format": "openrouter_reasoning"
  },
  "items": [],
  "default_config_id": "...",
  "source": "saved"
}
```

模型新增和更新请求只包含 `model` 对象，不再接收连接字段。

## 前端设计

模型服务页面分为两层：

1. “服务连接”：服务地址、API Key、思考接口格式、测试并获取模型、保存连接。
2. “可用模型”：默认模型、模型列表，以及当前模型的名称、上下文上限和图片理解能力。

候选模型来自“测试并获取模型”的结果，模型编辑区可以搜索并选择，也允许手动输入。服务连接的保存与模型配置的保存互不影响，避免用户误以为修改一个模型会改变凭据。

## 热更新

保存服务连接或模型配置时，Server 将全局连接分别合并到每条模型配置，然后调用 `Engine.apply_model_configs()`。默认模型仍由 `default_config_id` 指向的模型决定。

## 安全考虑

- API Key 只写入平台级持久化配置，响应不返回明文。
- 地址改变且请求未携带新密钥时清除旧密钥，避免跨服务泄漏。
- 候选模型、上下文检测和推理测试的错误响应不包含请求密钥。
- 所有管理接口继续使用管理员权限校验。

## 测试策略

- Store：v3 保存/恢复、v2 迁移、全局连接一致性。
- API：连接更新传播到全部模型、密钥保留和地址变化、模型 CRUD、默认模型、管理员权限。
- 探测：候选模型使用表单连接；上下文检测和推理测试使用已保存连接。
- Web：候选模型搜索纯函数测试、TypeScript 类型检查和 Biome lint。
