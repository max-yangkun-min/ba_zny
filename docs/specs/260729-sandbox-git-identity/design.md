# 技术设计

## 架构概览

Git 身份属于 Docker 沙盒用户 Home 的初始化内容。沙盒把用户 Home 挂载到 `/root`，
因此不能在镜像构建阶段写 `/root/.gitconfig`；镜像内同路径会在运行时被挂载遮蔽。

现有 `install_agent_home()` 同时覆盖新建容器和持久容器复用路径，并且在 Home 挂载完成后
执行。本功能复用该入口，幂等补齐 Git 身份。

```mermaid
sequenceDiagram
    participant Auth as 登录用户存储
    participant Engine as EngineRuntime
    participant Sandbox as DockerSandboxProvider
    participant Home as install_agent_home

    Auth->>Engine: 登录成功后登记 claims.name
    Engine->>Sandbox: 传入 user_id 与确认过的显示姓名
    Sandbox->>Home: 新建或复用容器时初始化
    Home->>Home: 规范化用户名
    Home->>Home: SHA-256 派生匿名邮箱
    Home->>Home: 仅在缺失时写入全局 Git 配置
```

## 技术选型

### 用户名来源

Socket 登录鉴权成功后，Server 只把认证 claims 明确提供的 `name` 登记到 Engine 的
进程内用户姓名缓存。Engine 不从通用 `username`、邮箱或 `sub` 推断显示姓名，因为这些
字段可能是邮箱、飞书 `open_id` 等不应公开到 Git 历史的标识。

`name` 缺失或为空时使用 `Blade User` 作为兜底。用户 Home 中已经写入的身份仍按现有
规则保留，因此进程内缓存不需要成为新的持久数据源。

### 匿名邮箱

使用带固定命名空间的 SHA-256：

```text
digest = sha256("blade-git-identity:" + user_id)[:12]
email = "user-" + digest + "@users.noreply.blade.local"
```

12 位十六进制提供 48 bit 标识空间，不暴露原始用户 ID，且无需新增密钥或配置项。

### 写入语义

`install_agent_home()` 使用 `git config --global --includes --get` 分别读取姓名和邮箱，
并通过非空白检查判断是否可用；`--includes` 保证通过全局 `[include]` 引入的身份也会被
识别。用户自行设置的非空身份保持不变，空白值则补齐默认配置。动态值通过 shell 位置参数
传递，用户名还会折叠控制字符和连续空白，避免命令注入及无效提交头。

## 调用入口与消费方

| 路径 | 行为 |
|------|------|
| Socket 连接预热 | 登记 claims.name，创建临时 provider 并初始化用户持久容器 |
| 会话首次执行 | 从 Engine 读取确认过的显示姓名并初始化或复用容器 |
| 持久容器复用 | 重新调用 `install_agent_home()`，为存量容器自愈 |
| daemon runtime | 在创建 Docker provider 前已分流，不修改本机配置 |
| 应用部署容器 | 不调用 `install_agent_home()`，不注入开发身份 |

## 测试策略

- 单元测试匿名邮箱的稳定性、用户隔离和原始 ID 不泄露。
- 单元测试中文、换行和 shell 特殊字符的规范化与 quoting。
- 单元测试邮箱形式的用户名回退为安全名称。
- 单元测试未登记显示姓名时不会从 opaque 用户 ID 推断作者姓名。
- 单元测试直接配置及 `[include]` 引入的已有身份不会被覆盖。
- 单元测试空白的已有身份会被替换为可用默认值。
- warmup 测试验证用户名解析结果传入 Docker provider。
- 运行相关沙盒测试与 Ruff 检查。

## 安全考虑

- 不读取或写入用户真实邮箱。
- Git 邮箱只包含不可直接还原的短摘要。
- 不把未经处理的登录用户名拼入 shell 命令。
- 不触碰 daemon runtime，避免修改平台不拥有的机器配置。

## 不做什么

- 不让匿名邮箱自动关联 GitHub、GitLab 等外部账号。
- 不新增用户可视化 Git 身份设置页。
- 不修改 Dockerfile 中现有的 GitHub URL 代理配置。
