# HTTP 插件的签名接入

标准 mcp.json 保留 loopback URL。manifest 的 Blade hosted_servers 提供启动命令。Host 为每个组织的每个 server 分配独立 loopback 端口；包声明的 URL 只保留协议和路径，启动程序监听 BLADE_PLUGIN_LISTEN 而不是固定端口。Host 提供 PLUGIN_ROOT、PLUGIN_DATA、HOME、TMPDIR、BLADE_PLUGIN_LISTEN；全局配置按 manifest 字段声明的 env 名注入。进程采用稳定的数字 uid，包只读，个人凭据从每次 tools/call 的 `_meta["cn.com.bladeai.agent/credentials"]` 读取。

Python ASGI 服务在启动前 `from blade_plugin_auth import PluginAuth`，用 `PluginAuth(mcp_app)` 包住 MCP 应用，再让 uvicorn 监听 BLADE_PLUGIN_LISTEN。此模块从 Host 支持目录通过 PYTHONPATH 提供，使用 sandbox 已有 cryptography。中间件公钥、plugin/server/generation 来自 Host 子进程变量，不用包自己持私钥。其它语言按 `ba/internal/host/sessionmcp/signature.go` 的 Verifier 语义验证 Ed25519；签名覆盖 HTTP 方法、原始 body SHA256、身份、目标、generation、30 秒有效期和一次性 nonce。

就绪探针带独立随机 `X-Blade-Plugin-Probe`，只可做 initialize、initialized、tools/list 和连接收尾，不能 tools/call。实际调用每个请求都有网关签名。Host 启动检查未经签名的 tools/list 必须拒绝，缺少签名中间件的包不会 ready，避免同容器其他插件直接绕过代理访问 loopback。

个人令牌缓存按 user + credential_revision 分开。登录失败返回 `isError:true`，并用 `_meta["cn.com.bladeai.agent/auth"]={"status":"login_required"}`，普通业务失败和超时不标过期。插件日志避免写密钥；Host 不收集原始 stdout/stderr，管理界面展示稳定业务原因。

一个插件的一组 server 共享同 uid/data。更新时全部旧进程退出才启动新进程，数据保留。插件自己保证 user 数据域隔离，不用会话 MCP session 当用户身份。

# 检索原文与回答引用

在 `extensions["cn.com.bladeai.agent"].result_presentation.evidence` 声明 `[{"server":"library","tool":"search"}]`。对应工具成功返回的 `_meta["cn.com.bladeai.agent/evidence"]` 为 `[{"id":"paragraph-id","title":"差旅制度","text":"住宿上限600元","url":"https://example.test/policy"}]`；url 可省略。text 放完整原文段落，不用知识库旧格式，也不自行指定引用编号。

Blade 只接受包声明的工具证据，清除已知凭据，绑定包摘要和调用身份，再分配 `[n]` 编号；插件把同一 id 返回多次也按不同条目保存。模型引用平台分配的编号。证据与工具结果一起写入 JSONL，查看历史直接打开原文快照，更新或卸载包不改变已经保存的内容。每次最多 20 条、单条原文 64 KiB、证据 JSON 总计 256 KiB，过限证据不接受，普通工具结果仍可用；作者应返回最相关的原文段落。详见 [证据快照设计](evidence.md)。

# 文件打开方式（一期，#4221）

插件可以用标准 MCP App 界面打开会话中的文件，提供编辑或业务处理入口。界面仍由 `resources/read` 返回 `text/html;profile=mcp-app`，通过 MCP Apps 的 postMessage JSON-RPC 与宿主交互；同一份 `ui://` 资源也能用于工具卡片。完整契约见 [文件打开方式设计](../261102-mcp-app-file-opener/design.md)。

## 声明与资源

在 `plugin.json` 中声明：

```json
{
  "extensions": {
    "cn.com.bladeai.agent": {
      "file_openers": [{
        "id": "proofread",
        "label": "公文校对",
        "extensions": [".docx"],
        "server": "proof",
        "resource": "ui://proof/editor"
      }]
    }
  }
}
```

`server` 必须对应本插件 `mcp.json` 中的服务名，`resource` 必须以 `ui://` 开头。每个插件最多 8 项；`id` 是插件内唯一的 1–32 个小写字母、数字或 `-`；`label` 是不超过 20 个字符的非空业务名称；`extensions` 为 1–16 个以 `.` 开头的小写扩展名。不合法的声明只忽略该项。

可选布尔字段 `default` 声明该项为默认打开方式，例如在上面的项中添加 `"default": true`。浏览器已记住的选择（包括「预览」）优先；未选择时使用唯一声明的默认项，有多个默认项则回到预览。默认打开同样会先在当前对话启用插件，失败时回到预览并提示。设计取舍见[二期默认打开方式](../261102-official-doc-proofread/design.md#2-默认打开方式平台)。

界面 HTML 必须是 UTF-8、最多 2 MiB；脚本、样式及其他运行所需资源随插件提供，确保断网环境可用。纯标准协议的最小示例见 [公文校对演示夹具](../../../tests/fixtures/plugins/docx-opener-demo/README.md)，包含 stdio MCP server 和无外链单文件界面。夹具不作为内置插件发布，安装走普通 Hub 插件链路。

## 接收文件信息

界面完成 `ui/initialize` 握手并发出 `ui/notifications/initialized` 后，宿主发送：

```json
{
  "jsonrpc": "2.0",
  "method": "ui/notifications/tool-input",
  "params": {
    "arguments": {
      "file": {
        "path": "公文/通知.docx",
        "name": "通知.docx",
        "revision": "0123456789abcdef0123456789abcdef"
      }
    }
  }
}
```

`path` 是会话内相对路径，用于显示及交给智能体；`revision` 是宿主计算的文件内容版本。文件版本变化时宿主重发这个通知，界面应重新读取内容，或引导用户处理未保存编辑。通知中的路径本身不授予文件访问权限。

## 读取与保存

界面通过 `tools/call` 的元数据申请操作当前打开的文件：

```json
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tools/call",
  "params": {
    "name": "load_document",
    "arguments": {},
    "_meta": {"cn.com.bladeai.agent/file": "read"}
  }
}
```

保存时同样调用业务工具（例如 `save_document`），把上面的 `"read"` 换成 `"save"`，在 `arguments` 放编辑后的业务数据。调用期间禁用保存按钮，并展示处理状态。

宿主转给 MCP server 的 `tools/call`，会在 `params._meta["cn.com.bladeai.agent/files"]` 中注入本次调用的文件授权：

| 界面申请 | MCP server 操作 |
| --- | --- |
| `"read"` | 从 `read[0].url` 用 GET 下载原始文件体，HTTP header 带 `Authorization: Bearer <read[0].token>`。 |
| `"save"` | 向 `write.url` 用 PUT 上传完整的新文件体，HTTP header 带 `Authorization: Bearer <write.token>`。 |
| 不带此元数据 | 本次工具调用不授予文件访问权限。 |

文件授权复用 [会话文件授权](files.md) 的一次性、短时 URL + bearer token 机制。请在工具返回前完成下载或上传，不把 URL、令牌放入界面、日志或工具结果。`read` / `save` 只授权当前打开的文件；业务参数中的其他路径不能扩大授权范围。

保存只提供输出授权。需要原文件模板的插件，应在此前的读取操作中保留模板，并用插件自己的业务参数关联编辑内容；不能假定保存工具还能凭旧授权再次下载。上传成功后返回正常 `CallToolResult`，失败返回 `isError: true`。

宿主负责为保存请求附带当前 `base_revision`，把插件上传的产物与原文件版本比对，成功时替换原文件并更新版本。版本冲突会拒绝覆盖，提示「文件在打开后被修改，请重新加载」，并保留生成的文件；插件界面显示宿主返回的错误，引导重新加载。界面不需要自行调用 BA 保存接口或管理打开方式令牌。

## 工具可见性与交给智能体

只供界面调用的工具在 MCP 工具定义中声明：

```json
{
  "name": "load_document",
  "inputSchema": {"type": "object", "properties": {}},
  "_meta": {"ui": {"visibility": ["app"]}}
}
```

这样读取和保存工具可由 App 使用，不暴露给模型。希望智能体完成理解、校对等工作时，通过 `ui/message` 发送完整的业务请求；宿主会把它放入对话输入框供用户发送。请求应包含文件路径、期望结果及写回位置。例如演示插件发送：

> 请校对文件 公文/通知.docx 的错别字、用词和标点，把每处问题作为 Word 批注写回原文件（作者 AI校对，正文 [高|中|低] 建议：<改正后的文字>；原因：<简述>），批注锚定到出错文字。

演示插件从 Word 批注解析可信度与建议，文件版本变化后重新读取；下载的 Word 也包含相同批注。它不使用旁置校对 JSON。打开方式一期不支持 `ui/update-model-context`，交给智能体的任务使用 `ui/message`。
