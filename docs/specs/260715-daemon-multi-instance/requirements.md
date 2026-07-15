# 需求文档：Daemon 多实例 + Session Runtime 绑定

## 简介

将 daemon 从"每用户一个"升级为"每用户多个独立实例"，每个 session 在创建时绑定具体的运行时（sandbox 或某个 daemon 实例），后续操作锁定在该运行时执行，不允许切换或回退。

## 关键决策

- **D-01**: 一个用户可注册多个 daemon 实例，每个有独立密钥
- **D-02**: session 创建时绑定 runtime_type + daemon_id，创建后不可变
- **D-03**: daemon 断线时，绑定该 daemon 的 session 执行工具报错暂停，不回退到 sandbox
- **D-04**: 新建 session 时如果选中的 daemon 离线，拒绝创建
- **D-05**: daemon_instances 表放 server 层（和 users/api_keys 同层）
- **D-06**: session_runtime 表放 host 层（和 session_index 同层）
- **D-07**: 前端设置页用"选中默认运行时"代替"启用/禁用"开关，新 session 默认用选中的
- **D-08**: daemon label 可在前端改名（方便区分"我的 MacBook"和"公司服务器"）

## 需求

### R-01 多 Daemon 实例注册

**用户故事：** 作为开发者，我想要注册多个 daemon（MacBook + 工作站），以便在不同环境间切换

#### 验收标准

1. 用户可在设置页注册多个 daemon，每个生成独立密钥（`dk_<16hex>`）
2. 每个 daemon 显示 label、hostname、连接状态、blade_home
3. 用户可修改 daemon 的 label
4. 用户可作废某个 daemon 的密钥（断开连接 + 删除实例）
5. 每个 daemon 有独立的白名单路径配置

### R-02 Session Runtime 绑定

**用户故事：** 作为用户，我创建的每个 session 应该记住它用的是哪个运行时，避免环境错乱

#### 验收标准

1. 创建 session 时，按用户选中的"默认运行时"绑定 runtime_type（sandbox/daemon）和 daemon_id
2. 绑定关系写入 session_runtime 表，创建后不可变
3. 后续 `_create_sandbox_provider` 按 session_runtime 记录选择 provider，不再看全局偏好
4. 旧 session（无 session_runtime 记录）视为 sandbox

### R-03 Daemon 断线处理

**用户故事：** 作为用户，如果我的 daemon 断了，session 中的操作应该明确报错，而不是静默切换到 Docker

#### 验收标准

1. daemon 断线时，绑定该 daemon 的活跃 session 的工具调用返回明确错误信息
2. 错误信息对智能体和用户都可见："本地运行时 <label> 已断开，请检查 daemon 进程"
3. daemon 重连后，该 session 自动恢复可用
4. 不允许回退到 sandbox

### R-04 新建 Session 离线检查

**用户故事：** 作为用户，如果我选的 daemon 不在线，创建 session 时就告诉我，别等发了消息才报错

#### 验收标准

1. 创建 session 时，如果 runtime_type=daemon 但对应 daemon 离线，返回 400/409 错误
2. 错误信息："daemon <label> 当前离线，请先启动"
3. 前端显示提示，引导用户启动 daemon

### R-05 默认运行时选择

**用户故事：** 作为用户，我想设置一个默认运行时，新建 session 自动用它

#### 验收标准

1. 设置页可选择"默认运行时"：Blade 沙盒 / 某个 daemon 实例
2. 默认值存为用户偏好（preference key: `runtime.default`）
3. 新 session 使用该默认值，用户也可在创建时覆盖
4. 默认 daemon 被删除时，自动回退默认值为 sandbox
