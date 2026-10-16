# OpenCLI 辅助探索

OpenCLI（`@jackwener/opencli`）有 100 多个网站的现成 adapter 和站点记录，以及适合智能体读页面的命令（结构化页面快照、网络请求列表、一步诊断）。本技能**只在探索阶段**用它找线索；生成的连接器不包含 OpenCLI，也不在运行时调用它。

## 是否可用

- 沙盒镜像默认不带 OpenCLI。先执行 `command -v opencli`。
- 没有时直接使用 `chrome` 和后续侦察步骤；本技能不为探索安装 OpenCLI，不改全局或用户级目录。联网与离线环境采用同一处理方式。OpenCLI 不可用不阻塞生成。

## 连接沙盒浏览器

沙盒没有 OpenCLI 的浏览器扩展，只能用 CDP 方式连接 browserd 管理的 Chrome：

```sh
export OPENCLI_CDP_ENDPOINT=http://127.0.0.1:9222
```

沙盒 Chrome 由同一用户的所有对话共用，browserd 按对话给标签页分组；OpenCLI 不认识这个分组，连上后能看到所有标签页。因此：

1. 先用 `chrome new <目标页面>` 在当前对话里打开页面。
2. 再用 `OPENCLI_CDP_TARGET=<只匹配这个页面的网址片段>` 让 OpenCLI 只附着这个标签页。
3. 不让 OpenCLI 新建、切换或关闭标签页，不操作其他对话或连接器登录会话的标签页。
4. 先跑一条只读命令确认能用；不能用就改用 `chrome` 命令，不研究原因。

## 用来做什么

- **查现成 adapter**：看目标站点是否已有 adapter（命令清单见 `opencli --help` 或安装目录里的 adapter 源码和文档，以安装版本的实际目录为准）。有的话读源码，提取接口地址、参数、字段含义、认证方式和拦截识别方法。这些是线索，要在当前环境重新验证。
- **读站点记录**：已有的站点记录（`~/.opencli/sites/<site>/`，以及 OpenCLI 技能里的站点说明）可能写了已知接口和字段代号，同样要重新验证。
- **辅助侦察**：`analyze` 一步给出站点类型、反爬识别和最近的 adapter；`network` 列出数据请求和响应结构；`state` 给出带编号的可交互元素清单。这些都比 `chrome html` 读整页省 token。
- **直接运行现成 adapter**：只允许只读命令，作为“这个网站在当前环境能否取到数据”的证据，计入联网预算。不运行任何写入、发布、下单类命令。

## 不做的事

- 不生成 OpenCLI adapter，不把 OpenCLI、Node 运行库、`node_modules` 或 adapter 源码打进连接器包。
- 不用 OpenCLI 尝试绕过已出现的风控：它连的是同一个沙盒浏览器，换工具不改变结果。
- 不把探索时 OpenCLI 的输出原样当作产物，也不在报告里粘贴其中的 Cookie、请求头或账号资料。
