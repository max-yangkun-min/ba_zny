# BA与runner独立接入BSS

Blade Service Deployer可以自动填写这些配置，BA和runner也可以通过自己的环境文件启动；会话runner由BA交接沙盒绑定，不配置集群级凭据。本文只补充BSS接入，数据库、Redis、OAuth、模型服务和工作区配置继续按[开发指南](DEVELOPMENT.md)或现有容器启动说明设置。

## 选择一种连接模式

| 模式 | BA配置 | 会话runner要求 |
| --- | --- | --- |
| BSS集群，包括仅一台combined节点 | `BLADE_SANDBOX_CLUSTER_URL`、`BLADE_OS_SERVICE_TOKEN` | 能访问BA及BA返回的节点地址，无需这些环境变量 |
| 未登记的单执行节点 | `BLADE_SERVICE_SANDBOX_URL`、`BLADE_SANDBOX_SERVICE_TOKEN`、`BLADE_SERVICE_SANDBOX_PANEL_URL` | 从BA取得节点地址和凭据，不预配静态BSS密钥 |

BSS首次节点引导、密钥生成和OS配套步骤由[BSS手工部署指南](https://github.com/blade-hq/blade-sandbox-service/blob/main/docs/control/manual-deployment.md)维护。BA使用已经ready的节点，不在BA内安装、登记或接管Docker容器。配置集群后，归属查询失败会报错，不回退到未登记节点。

## 集群模式

在BA环境文件中配置：

```dotenv
BLADE_SANDBOX_CLUSTER_URL=http://192.0.2.10:19094
BLADE_OS_SERVICE_TOKEN=
```

将文档地址替换成从BA所在网络可达的BSS控制面地址。第二项填入BSS配置的`BLADE_SANDBOX_CONTROL_TOKEN`原值；这是当前代码使用的字段名，不能因名称包含OS就填入另一份密钥。若BA同时调用OS的桌面图标接口，OS的同名服务调用凭据应保持原有一致关系。

BA不需要管理员委托密钥或身份/HOME回查密钥。正常会话runner不配置上述路由密钥、集群地址或静态节点密钥：它通过BA的`/internal/runner/prepare-sandbox`取得本次执行的节点地址、节点凭据、容器与归属代次，并沿用这份绑定。runner需要能访问BA和返回的BSS节点，但不自行重新分配用户。

BA的归属查询见[`cluster_route.py`](../host/src/blade_agent/host/sandbox/cluster_route.py)，会话runner的准备交接见[`execution/open.go`](../ba/internal/runner/execution/open.go)和[`execution/bss.go`](../ba/internal/runner/execution/bss.go)。Go辅助执行/独立集成测试中仍有直接解析路径，不能据此要求所有会话runner携带集群级凭据。

升级既有部署时，先使用包含本次准备绑定修复的runner镜像，再移除原先冗余的BSS环境项。本次修复前的连接检查仍依赖全局配置；只修改环境说明不会改变旧镜像的行为。

## 未登记的单执行节点

不配置`BLADE_SANDBOX_CLUSTER_URL`，BA配置：

```dotenv
BLADE_SERVICE_SANDBOX_URL=192.0.2.10:19090
BLADE_SERVICE_SANDBOX_PANEL_URL=http://192.0.2.10:19092
BLADE_SANDBOX_SERVICE_TOKEN=
```

凭据填入该独立BSS节点的同名服务凭据；会话runner通过BA获得准备好的绑定。它只连接这台执行节点，不提供OS集群管理、自动选节点或失联迁移；BSS无OS共享目录时，HOME使用Docker命名卷。使用OS共享文件与管理面板时，按BSS指南接入combined/集群模式。

## 跨机器回连

在BA中指定沙盒可达的公开服务地址：

```dotenv
BLADE_PUBLIC_API_URL=https://agent.example.com
BLADE_SERVICE_GITEA_URL=https://gitea.example.com
```

`BLADE_SERVICE_GITEA_URL`是BA已实现的Gitea服务地址字段。生产公开地址还要写入固定文件`/etc/blade/endpoints.json`，并保留该文件中其他服务项，例如：

```json
{"services":{"agent":"https://agent.example.com","gitea":"https://gitea.example.com"}}
```

地址表加载与环境字段映射见[`service_endpoints.py`](../host/src/blade_agent/host/service_endpoints.py)。这些地址与BA访问BSS的内部地址不同。沙盒在另一台机器时，沙盒内的`host.docker.internal`指向BSS机器，不能依靠它找到BA或代码仓库。

## 如何使配置生效

源码启动可使用仓库根目录`.env`；BA负责读取BSS配置。独立runner继续配置其BA连接、Redis和共享工作区，不需要复制BA的BSS环境文件。容器使用各自的`--env-file`或Compose `env_file`。例如在已有Compose服务上添加：

```yaml
services:
  ba:
    env_file:
      - /private/ba.env
```

这是合并到现有BA服务的片段，不是完整BA/runner Compose。文件权限设为0600；`docker run --env-file /private/ba.env ...`同样有效。仅在shell里给docker客户端设置变量不会把它传进容器；Compose的环境插值文件和服务的`env_file`也不是同一件事。

更改环境后用原Compose重建对应服务，保留数据库、工作区、插件密钥及其他原挂载；只运行`docker restart`不会重新读取环境文件。滚动替换runner前先检查活动任务，已有工作区中的runner服务密钥需保留，不重新生成。

验收包括：BA准备沙盒、runner接收并使用准备绑定、文件读写、Bash、file-daemon、浏览器操作及技能调用。进程健康检查通过不能替代这些链路验证；401先核对凭据对应关系，503再检查控制面和节点是否ready。
