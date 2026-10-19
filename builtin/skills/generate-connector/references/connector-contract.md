# 连接器包与运行契约

本技能默认生成采用以下扩展格式的连接器包。完整包保存在当前用户 `$HOME/.blade/connectors/<name>/`（沙盒中即 `/root/.blade/connectors/<name>/`）。BA 直接读取，无须 BH 安装记录；目录名与 plugin.json 的 name 一致。BA 接口中的标识为 `connector.personal.<name>`，不要把此前缀写进清单。使用方应用负责保存每个用户的配置和私有连接状态，并在调用工具时注入这些数据。这是本技能约定的应用扩展，不是所有MCP客户端共有的认证机制。

下文的 `$schema` URL、`cn.com.bladeai.agent` 及其带斜杠的metadata键是协议规定的精确字符串，必须原样保留；它们不是需要模型自行理解或猜测的产品名称。输出包、校验脚本及调用方必须使用相同字段。若用户明确提供了另一种目标包格式，应先明确兼容要求，不能直接重命名这些协议键。

包根目录的最小结构：

```text
plugin.json
config.schema.json
mcp.json
server.py
```

`plugin.json` 示例，业务名和工具列表按目标修改：

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  "name": "business-connector",
  "version": "0.1.0",
  "description": "连接业务系统并提供指定操作",
  "extensions": {
    "cn.com.bladeai.agent": {
      "display_name": "业务系统",
      "config": {
        "schema": "config.schema.json",
        "fields": {
          "base_url": {"scope": "personal", "secret": false},
          "token": {"scope": "personal", "secret": true}
        }
      },
      "connector": {
        "lifecycle": {
          "connect": {"server": "business", "tool": "connection_connect"},
          "verify": {"server": "business", "tool": "connection_verify"}
        },
        "operations": [{"server": "business", "tool": "records_list"}]
      }
    }
  }
}
```

没有配置项的连接器可以省略整个 config；声明 config 时也可使用空 fields 和空 properties。不要虚构账号字段。配置 schema 是 JSON Schema object，使用 `$schema: "https://json-schema.org/draft/2020-12/schema"`，本约定不接受 draft-07。字段须和 fields 一致，secret 字段同时声明 writeOnly。按真实认证方式选用户可理解的配置或登录页；不把 Cookie、Cookie header、浏览器状态做成用户填写字段。登录后产生的会话状态走私有 connection_state；账号过期时回到原登录方式。认证体验和平台支持要求见 [authentication.md](authentication.md)。

```json
{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{"business":{"type":"stdio","command":"python3","args":["${PLUGIN_ROOT}/server.py"]}}}
```

浏览器认证可在 connector 下增加 `"authorization":{"type":"browser","url":"https://目标登录页"}`。URL 必须为真实 http(s) 地址，不带用户名密码。BA 将打开专用认证页面并呈现当前用户的沙盒浏览器；用户完成人工登录后才调用 connect。connect 从私有 browser_session 读取真实登录会话 ID，验证后保存到 connection_state，后续工具通过该 ID 设置 BLADE_SESSION_ID 复用 chrome 标签组。无配置项时省略 config.schema.json 和 config，不生成 Cookie 表单。

stdio 使用逐行 JSON-RPC；stdout 仅协议结果。实现 initialize、ping、tools/list、tools/call，忽略没有 id 的通知。工具 inputSchema 使用 object；connect/verify 通常没有业务参数。使用可用 SDK 或兼容上述方法的实现。

tools/call 请求的 params._meta 由使用方应用注入，命名空间 `cn.com.bladeai.agent/`：

- `credentials`：本次调用的用户配置对象。
- `browser_session`：浏览器认证的真实沙盒登录会话 ID；connect 保存到私有状态，后续业务复用，不从模型参数接受替代。
- `connection_state`：该用户此前保存的私有连接状态，可能为空。
- `user`、`session`：使用方应用注入的身份信息，不从业务 arguments 接受替代。

连接器从 metadata 读取配置，不把密码做成模型可见工具参数。结果示例：

```json
{
  "content": [],
  "structuredContent": {"status":"connected","account":{"label":"测试账号"}},
  "_meta": {"cn.com.bladeai.agent/connection_state":{"cookie":"由运行时产生的私有状态"}}
}
```

Cookie、Token 等只走私有 metadata；structuredContent/content 为模型可见业务结果。使用方应用保存连接状态并剥离私有 metadata。不要把上面的说明字符串当实际 Cookie。verify 必须实际验证目标能力的访问条件，不能只判断状态文件或公共菜单存在。需要认证的业务须有真实授权成功的证据；公共能力可以验证实际访问成功，但不能据此声称账号已登录。无状态 Token 认证可以返回空连接状态。

`plugin.json` 和 `mcp.json` 都必须有上述 `$schema`。connect 和 verify 成功都必须返回 `structuredContent.status: "connected"`；返回 `authorized` 或仅 `authorized:true` 不符合本约定的生命周期验收。包内自测必须检查这两个约定，不能只检查HTTP成功。

站点明确拦截返回独立的 UPSTREAM_BLOCKED/需人工验证错误，禁止当作空结果或凭据错误；不能用 broad except 吞掉拦截并继续其他入口。登录失效：返回 isError:true、业务错误码 AUTH_REQUIRED，并在 `_meta` 放 `cn.com.bladeai.agent/auth: {"status":"login_required"}`。权限不足、网络失败、写入结果未知使用不同业务错误，避免原始异常/请求体泄密。

业务操作只暴露用户要求的能力。MCP 与底层 CLI 之间传递凭据用进程 stdin 等私有通道；最终只输出明确选取的业务字段。每次调用可能是新进程，不依赖进程全局变量保存登录。

## 模型可见的业务结果

工具调用链可能只展示MCP的content文本，而不展示structuredContent。业务操作应在content文本中同时包含有界、非敏感的实际业务明细，如记录ID、名称、分页信息和用户所需字段；不能只有计数摘要。只序列化明确选取的业务结果，不序列化调用metadata、凭据或connection_state。生成时直接检查 MCP 返回的 content 包含实际记录字段；用户正式连接后，后续使用任务再在应用内确认模型能读到明细，而非仅报告调用成功。不为了这项使用验证在生成收尾等待正式连接。

## 两种形态的运行方式

### MCP + API / CLI

`server.py` 从 metadata 的 `credentials` 读用户配置，直接向目标系统发 HTTP 请求。需要登录换 token 的，connect 时登录并把 token 放进 `connection_state`，业务调用复用；token 失效时返回 login_required。只用 Python 标准库和沙盒已预装的库；缺少依赖时在报告中说明，不在运行时安装，也不把第三方库打进包。

复用已验证的现成 CLI 时，先满足 SKILL.md 对官方或用户明确信任实现的要求；非官方 CLI 的接口线索不自动授权向该实现传凭据。`server.py` 从同一私有 metadata 取得配置，通过环境、stdin 等私有通道调用 CLI，不能把凭据放在参数或模型可见输出里。返回结构化业务数据并遵守本文的 content 明细及错误分类要求；CLI 帮助可用不等于认证和业务可用。OpenCLI 的范围仍见 [opencli.md](opencli.md)。

CLI 依赖须在沙盒重建后仍可用：使用镜像预装的 CLI / 运行库，或在持久化 `$HOME` 下隔离安装固定版本，记录来源、版本与安装位置。仅在系统层运行 apt 或全局包管理器安装不能作为交付；持久目录里的脚本、软链或虚拟环境也不能依赖仅临时装在系统层的运行库。生成时在最终环境准备并实测，保存的连接器按运行时 `$HOME` 解析持久位置，启动时校验所需命令和依赖；缺失或版本不适用时明确报依赖错误，不自动下载安装。最终包不引用探索临时目录，也不将 Node 运行库打包。无法满足这些条件时报告缺口，改选已验证的 API 等路径。

### MCP + 浏览器

`server.py` 通过沙盒预装的 `chrome` 命令操作浏览器，用 `BLADE_SESSION_ID` 指定登录会话的标签组：

```python
def chrome(session, *args):
    env = dict(os.environ, BLADE_SESSION_ID=session)
    result = subprocess.run(['chrome', *args, '--timeout', '15000'], env=env, capture_output=True, text=True, timeout=25)
    if result.returncode:
        raise ParseFailed('浏览器操作未完成；未自动重试')
    return result.stdout.strip()
```

- connect 从 `browser_session` 取登录会话 ID，验证后存入 `connection_state`（如 `browser_session_id`）；业务工具从 `connection_state` 读取，不使用当前聊天的会话 ID。
- 取数据优先 `chrome eval` 在页面内调用站点同源接口并返回精简 JSON；其次读页面内嵌状态；再次 `chrome text` / `chrome html` 读页面内容；操作类用 `chrome click` / `fill` / `select`。`eval` 只读，改页面用操作命令。
- 每次读取前先识别拦截页和登录页，再解析业务数据。
- 同一连接器的调用串行操作同一组标签页，不新建大量标签；需要新标签时用完关闭。

## 静默错误自查

以下问题不会报错，但数据是错的。验证时至少挑一条记录和页面上的值逐项对照：

- **单位和量级**：“万”和“元”、百分比是否已乘过 100、金额是否含税。
- **字段错位**：两个字段看起来都合理（如原价和现价、创建时间和更新时间），要和页面标签对上。
- **兜底掩盖失败**：`or 0`、`or ''`、`return []` 会把解析失败变成“零”或“空”；解析不到应报解析失败，只有页面或接口明确显示无数据才返回空结果。
- **参数被悄悄改写**：超出范围的分页数、日期不要静默截断，返回参数错误让模型修正。
- **等待不够**：页面还没加载完就读取，得到空列表；用目标内容出现作为就绪条件。
- **依赖界面文字**：按钮文字、`aria-label`、`placeholder` 会随语言和改版变化，选择器优先用稳定的结构或属性。
- **登录态串号**：连接验证时记录账号标识，业务调用发现账号变化时返回需要重新连接，不继续用别人的数据。

## 错误分类

| 情况 | 返回 |
|---|---|
| 参数不合法 | 业务错误，说明哪个参数怎么改 |
| 明确无数据 / 记录不存在 | 正常结果，明确写“无数据” |
| 需要登录、登录失效、账号变化 | `isError:true`，`AUTH_REQUIRED`，`_meta` 带 `login_required` |
| 站点拦截 / 人机验证 | `isError:true`，`UPSTREAM_BLOCKED`，说明需要人工动作 |
| 超时 | 超时错误，写入类注明结果未知、不要直接重试 |
| 其他请求失败或解析失败 | 执行失败，不伪装成空结果 |
