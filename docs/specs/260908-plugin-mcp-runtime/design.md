# 插件 MCP 配置与运行时

关联 #2270、#2274、#2275。以 2026-09-08 issue 定稿为产品依据。

## 配置与失败边界

只从插件根 mcp.json 加载官方 Agent Plugins 1.0.0 格式，官方 schema 原样本地打包。配置文件或版本无效只影响 MCP；单 server 的语义错误、不可用 transport、认证引用错误只影响该 server。错误文本不包含配置值。Skill 独立准备，MCP 不生成 Skill。

标准 HTTP headers 保留原始值，包括 env:、file:、${VAR} 等字面文本。BA 的 cn.com.bladeai.agent/mcp-auth.json 使用独立 schema，按原 server key 引用 bearer_token_env_var 或 env_http_headers。只保存变量名；冲突的 header 来源报配置错误，不能回退借用平台 Bearer/Cookie。

stdio command 是单个可执行文件名或 ./ 插件路径；cwd 默认为插件根，显式路径必须在插件根或专属 PLUGIN_DATA 中。args/env/cwd 只做单次非递归 PLUGIN_ROOT/PLUGIN_DATA 展开。数据目录固定为实际 runtime 根目录下的 `plugin-data/<plugin>`，不能把整个 workspace 当作插件数据目录，也不能经父目录或插件目录符号链接重定向。包内路径在实际运行环境再次解析校验，不能靠 Host 路径替代 daemon/sandbox 的文件语义。

## 执行接口

MCP 独立描述保留 plugin/server 身份、原配置与认证变量引用。所有 list/call/read 操作使用会话 command_runner，在实际 daemon 或 sandbox 执行固定版本 mcp2cli。Host 不直接启动插件命令或连接 MCP。自动发现保留完整 tool 元数据，只将可供 model 调用的原 MCP toolName 投影到提示词。入口使用 --call <原工具名称>，wrapper 按保存映射取得 CLI alias，并通过固定客户端的 --expect-tool-name 在调用前防止远端别名漂移。wrapper 并发有界读取 CLI stdout（4 MiB）与 stderr（128 KiB）；任一流超限立即按既有进程组清理路径结束调用，不能先由 communicate 无界聚合后再截断。

固定 fork 的 literal: 参数防止标准 header 被解释，bearer-env: 在执行进程内取值并加 Bearer。HTTP request hook 在发请求前拒绝带配置头的跨 origin 重定向。同 origin 重定向可用；本轮不支持 SSE，不启用 session daemon。

选择、准备状态、运行配置分离：取消只改变数据库选择和提示词，不删除配置或文件。历史卡片仍按原 server 来源调用，每次经过平台认证和会话 ACL。晚到的发现结果不能重新勾选插件。

## 验证与非目标

回归验证覆盖字面值与认证引用区分、单 server 故障隔离、路径逃逸、单遍展开、无 Host 环境兜底；运行集成覆盖 sandbox/daemon、超时取消、缺失与失效凭据以及输出不泄露。MCP Apps UI、上下文 diff 与完整离线镜像验收由后续关联任务完成。

不做 OAuth、凭据页面、用户密钥数据库、file: 凭据引用、自动插件更新、取消删除、MCP 原生客户端或生产部署。

规范依据：https://agent-plugins.org/specification （7.2、9）。
