# gpu11 全新部署与验证

2026-10-21 部署独立 Trade Advisor，产品入口 https://trade.bladeai.com.cn，后台与浏览器登录授权均使用 https://agent.preview.bladeai.com.cn。没有接管 dev16、PA 或重建预览 BA。

## 部署事实

- 应用源码：97b1e37038ff8bb24554aa9837511aac09cf46d4。
- 主机与目录：gpu11 `/opt/trade-advisor`；私有配置 `config.local.json`，全新持久数据 `data/`。
- 镜像：`trade-advisor:97b1e3703`，ID `sha256:c768a7909867c9740dd8774c6e56e088fabfe31cb3dcb81c8229ba6bf1bd6a2d`，携带对应 source revision 标签。
- 容器：`trade-advisor-trade-advisor-1`，仅发布 `127.0.0.1:21031`，Python 8767 仅容器内可见。观察期间 healthy、重启0。
- 首次登录前只读检查：用户0、研究0，未从旧服务复制账号或交易数据。管理员配置为用户指定的预览身份；密码与凭据未写入代码、配置或 PR。
- 入口配置：blade-edge #6；gpu11 配置仓仅提交新路由 `94b74fb`，保留原有 maps 的未提交修改。150、DNS和证书未改。

## 构建与恢复边界

SDK 与应用在 Linux 构建，Python SDK 与历史依赖分别使用独立环境。最后装配复用同一源码的已验证 build stage 和相同 requirements 的已完成依赖层，避免归档权限差异导致重复下载；操作文件和日志保留在部署目录。未发布 Release、Git tag 或推送镜像仓库。

新部署不存在需要迁移的业务数据；回退入口可移出新增 conf 后校验/reload。后续更新先备份整个 data（含 SQLite、密钥和文件），再将镜像和对应数据配套恢复；不得删除旧环境或共享数据。

## 已完成的验证

- Node 122 项领域/身份回归通过；后续针对身份、退出和授权变化的16项检查及登录补充检查通过。
- Python 使用策略声明的 mcp==1.30.0 环境：90项完成、2项按原有环境条件跳过。
- workspace SDK / 应用类型与生产构建通过；独立离线 HTTP 审计113个方法/路径，鉴权待复核0，只有预期的历史数据来源不可用503。
- 完整 nginx -t、真实公网 TLS、健康与创作深链200，匿名身份API401；预览 BA 版本入口在路由前后均200。
- 真实公网 /api/auth/start 返回200，临时 Cookie 带 Secure / HttpOnly，授权源准确为 agent.preview；真实浏览器展示“登录一路长红”，点击后进入正确的预览 BA 授权页，来源为 trade.bladeai.com.cn、当前账号正确。

## 授权和研究验收

新增应用授权需用户在当前授权页确认；确认后继续核对应用角色、工作台/设置、刷新和退出。当前不能将模拟授权、健康或页面200称为真实授权与研究完成。行情授权未配置前明确失败，不使用模拟行情替代。
