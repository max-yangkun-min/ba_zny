# GitHub 内置连接器

关联：[#4201](https://github.com/blade-hq/blade-agent/issues/4201)。本实现采用已确认的 PAT + 官方远程 MCP 代理方案。

## 选择和边界

包作为普通 stdio 内置连接器由目录扫描发现，不注册为托管 HTTP 连接器。用户只填写个人访问令牌，复用 BA 加密配置及每次调用的 `_meta` 凭据注入；代理不保存令牌，不改沙盒 gh/git 配置。固定访问 github.com 的官方 MCP 地址，禁止重定向携带令牌；错误不透出异常、上游错误正文或请求元数据。

`tools/list` 在没有凭据时也必须可用，因此返回随包交付的官方定义快照。刷新脚本只保留 manifest 声明的 25 个业务工具，缺项不覆盖文件；审核后提交快照。代理只接受快照中的业务工具和三个连接生命周期工具。写入确认由工具描述表达，平台不增加业务审批状态机。业务结果原样返回；401/403 提示重新连接，写入请求网络失败提示先核对结果，避免重复写入。

连接与验证调用 `get_me`，从返回内容提取 login；断开只清除连接状态。Web GitHub 入口复用飞书的 `/connectors` 管理入口，移除旧 GitHub 提示词与参数解析。连接管理卡片及连接后的工具启用使用已有 SDK 能力，不新增公共协议。

不做 GHES、OAuth/设备码、gh/git 凭据、文件同步记录、GitLab/Gitea、版本校验和部署网络策略变更。

## 消费方和不变量

扫描包括内置 Web 的桌面/移动共用宿主、ChatRouteBridge、agent-client、agent-react、浏览器扩展及 PA：旧 GitHub 授权提示词仅存在于 Web 宿主。SDK/扩展/PA 通过既有连接器目录消费新包，无需各自新增 GitHub 分支。I3 的工具路由依赖现有 operations 与生命周期分离契约；本次测试验证包发现及这两个工具集合。I1/I2/I4/I5 未触达：不修改输入消费、运行恢复、消息发布、实时/历史事件或归属机制。

Python 代码仅在独立沙盒 stdio 进程运行，同步标准库 HTTP 不进入 BA Python 服务的协程事件循环。

## 验证

离线 Python 测试覆盖 25 项快照、未知工具拒绝、凭据请求头、JSON/SSE、401/403、生命周期和写入结果未知。Go 测试验证新包被实际目录发现及契约解析。Web 验证旧参数不再解析，以及新入口不创建会话而打开连接器管理，并执行 lint/typecheck。可选在线验证限 `get_me` 与仓库搜索，不执行写操作。真实部署及 PA 持久时间线端到端未在此范围宣称通过。


## 包图标

使用 [GitHub 官方 Mark PNG](https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png)，缩放并保留白色衬底，避免深色主题不可见。图片随包交付，不依赖外部资源。连接器目录复用 entity mentions 的 `packageIcon` 读取与 64 KiB/格式约束返回 data 图片；共享 `SessionPluginIcon` 直接显示该格式，既有安装插件仍走原有认证图片请求。目录卡片、输入框连接器行、待选及已启用头像共用此链路，不为 GitHub 添加专用路由或显示分支。输入框旧的 GitHub 快捷项已有 SVG，保持原样。
