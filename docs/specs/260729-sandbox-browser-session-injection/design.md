# 技术设计

## 架构概览

复用现有会话环境解析器取得 `BLADE_API_URL` / `BLADE_API_TOKEN`，由 Engine 向真实
会话的 `DockerSandboxProvider` 提供认证配置解析器。Provider 每次复用沙箱时即时解析，
并将变化后的配置以 `0600` 文件写入用户持久 Home；browserd 在每次确保 Chrome 可用时
读取配置并通过 CDP 写入或清除 API Origin 专属的 localStorage。SDK 授权页只在自身
Origin 内读取该值，并用 Bearer 请求完成授权自举。

```mermaid
sequenceDiagram
    participant Engine
    participant Provider as DockerSandboxProvider
    participant Browserd
    participant Chrome
    participant SDK as SDK 授权页

    Engine->>Engine: 解析当前会话 BLADE_API_URL / TOKEN
    Engine->>Provider: 创建用户沙箱 + 认证配置解析器
    Provider->>Engine: 每次复用时解析当前凭据
    Provider->>Provider: 写 /root/.blade/browser-auth.json
    Browserd->>Chrome: ensureChrome
    Browserd->>Chrome: 设置 API Origin localStorage
    SDK->>Chrome: 打开 Blade Agent 授权页
    Chrome->>SDK: 授权页读取 Token 并发送 Bearer
```

## 配置与数据格式

新增 browserd 内部配置文件：

```json
{
  "token": "sk-blade-v3-...",
  "storage_key": "blade-sandbox-auth-token",
  "urls": [
    "http://host.docker.internal:8020",
    "http://192.168.1.20:8020"
  ]
}
```

- 文件位置：`/root/.blade/browser-auth.json`。
- Provider 通过 Docker archive 写入，不把 Token 放入命令参数。
- `urls` 来源：
  1. 会话环境中的 `BLADE_API_URL`；
  2. Socket 握手记录的用户可见主机，按 SDK 默认端口 `8020` 组装。
- browserd 只接受语法有效的 HTTP(S) URL；无效值跳过。
- localStorage 按完整 Origin 隔离，Origin 包含端口；因此 `host:8020` 中的 Token 不会
  被同 hostname 的 `host:3000` 预览应用读取，也不会自动进入任何 HTTP 请求。
- SDK 授权页发现普通登录态缺失时，只在自身 Origin 读取该存储，并通过
  `Authorization: Bearer` 重新请求授权页；确认提交沿用同一方式。
- Token 为空时配置作为清除指令保留，browserd 删除此前注入的存储项。
- browserd 将最近管理的 Origin 持久记录到
  `/root/.blade/browser-auth-origins.json`，配置移除地址时同时清理旧 Origin。

## 时序与更新

1. 预热会话 `.warmup` 没有真实 session token，因此不写认证配置。
2. 真实会话首次取得或复用默认容器时解析配置；配置变化时才写入，非 default Skill
   沙箱不处理。
3. Provider 按共享容器记录最后一次成功写入的 payload；不同会话交替使用同一用户容器
   时，以共享状态判断是否需要覆盖文件。
4. browserd 对配置内容计算指纹，同一 Chrome 生命周期内没有变化时不重复调用 CDP。
5. Chrome 重新拉起时清空已同步指纹，保证再次注入。
6. Provider 的认证刷新不受 browserd 健康探测缓存影响，避免下一次沙箱使用仍保留旧值。
7. Token 消失或 API Origin 变化时，browserd 清除对应的旧存储项。
8. 解析或写入失败只记录日志，不影响 Chrome、沙箱或会话继续使用。

## API 与数据库

本功能不新增公开 REST API，不新增数据库表，不修改 SDK 协议。认证配置仅是
Server/Provider/browserd 之间的内部文件契约。

## 测试策略

- Python 单元测试：
  - 有 Token 时写入正确的持久认证配置；
  - Token 消失时写入清除配置；
  - browserd 健康探测缓存命中时仍解析最新认证配置；
  - 认证刷新失败不阻断普通沙箱复用；
  - 两个会话共享容器时按共享 payload 正确覆盖；
  - Engine 同时传入内部 API URL 和用户可见地址。
- Go 单元测试：
  - 配置解析与 HTTP(S) URL 过滤；
  - CDP Origin localStorage 写入与删除参数；
  - API Origin 变化时清理旧地址；
  - 相同配置不重复同步，Chrome 重启后允许再次同步。
- Server 单元测试：
  - SDK 授权页在存在沙箱 Origin 凭据时使用 Bearer 自举；
  - 普通用户没有沙箱凭据时仍进入原登录流程。
- 回归测试：现有 browserd profile、ensure/self-heal 与 sandbox provider 定向测试。

## 安全考虑

本期保证 Token 不进入生成应用的源码、构建参数、URL 或同主机其它端口的请求，并沿用
现有用户 Home 与默认沙箱隔离。根据已确认范围，不新增临时授权、浏览器实例绑定、权限
收缩或额外加密机制。
