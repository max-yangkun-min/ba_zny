# Trade Advisor 统一登录

基线 main e3e9e81c8。参考 apps/personal-agent/server/auth.ts，以同一 BA SDK code exchange 建立应用会话，替代本地密码与二次 BA 绑定。用户已明确选择 https://agent.preview.bladeai.com.cn。

## 身份与配置

部署文件 config.local.json 保存 publicUrl、baUrl、adminUserIds 和 dataDir，类似 PA，不新增环境变量。baUrl 是授权与后台 SDK 的唯一地址来源，不允许用户覆盖。用户主键使用授权返回 ID；名称只用于展示，不能决定权限或合并用户。新用户使用应用默认额度，角色由明确的 ID 列表决定；普通管理界面仅管理禁用与额度。管理员配置变化在每次服务启动时同步，既有应用登录也遵循最新角色。

登录请求绑定随机 state 和 HttpOnly 临时 Cookie，五分钟有效，一次使用。后端交换成功后在同一 SQLite 事务内保存用户、加密凭据及会话。应用 Cookie 根据配置 publicUrl 决定 Secure，与代理内网 HTTP 无关。API 变更请求检查 Origin；无 Origin 的业务工具请求继续通过受限 bearer 验证，登录完成必须有匹配 Origin。

退出只撤销应用会话。禁用用户撤销其登录并更换授权 epoch，使已发任务能力失效；重新启用后必须重新登录。上游 401 转为明确的重新登录状态，403 等非登录错误保持业务失败，不自动创建新任务。

## 消费链

main.tsx → AuthGate → 统一登录弹窗 → /api/auth/start /complete → Store 用户与登录 → v2_bindings 加密授权 → ResearchRuntime / 后台观察 / SDK；普通业务页面只调同源应用 API。设置、工作台、创作、归档入口一起删除连接提示，业务错误不直接展示 SDK 地址与技术正文。

新应用直接建立新身份 schema，不迁移密码表；部署新数据目录，保留旧目录供人工核对，不重置或清理已有目录。测试夹具改用明确的身份预置，不保留生产密码接口来服务测试。

## 部署与非目标

blade-edge 新增 39/conf.d/trade-advisor.conf，在 127.0.0.1:8085 按 Host 转到 gpu11 本机 127.0.0.1:21031，复用代理头、流式和超时。150、DNS、证书以及 agent.preview 不变。配置仓与应用 PR 互相关联。

不修改 BA/SDK 认证协议、策略研究/回测规则，不发布 tag，不搬迁旧账号或共享全权账号。

## 验证

针对身份边界增加真实 HTTP inject 回归：state/Cookie/Origin、过期与重放、失败交换不建用户、两身份隔离、管理员指定、禁用与退出、加密存储和 Cookie。保留既有领域回归并替换身份夹具。类型检查与生产构建验证 UI/后端接线；nginx 用目标配置校验。域名、真实授权及研究验收单独记录，模拟授权不能冒充真实登录。

## 退出请求修正

线上退出失败源于客户端给无正文 POST 发送 JSON Content-Type，服务端解析空 JSON 时返回400。统一请求封装仅在存在 JSON 正文时设置该请求头；退出和删除请求均保持无正文。身份回归通过真实 dataClient 请求形态验证退出成功、清 Cookie、旧会话失效。

## 模型目录作为默认选择来源

全新应用无模型配置时，工作台及研究入队使用当前授权身份的实时模型目录默认值，移除写死的旧模型名。确认框展示目录中的模型供用户选择，未加载目录或选择无效时不提交。显式配置或已确认模型不可用仍报错，不暗中切换模型；入队保存最终完整模型 ID，后台运行继续使用该冻结值。创作、试运行与研究共用入队解析，保留旧版入口共用同一解析函数。

## 独立应用的 React 实例边界

应用与 workspace SDK 的开发依赖可解析到不同版本的 React。生产构建显式去重 React / React DOM，让 SDK Markdown 等组件与宿主共享同一 dispatcher；保持详情和 SDK 按需分包。验收用真实研究详情深链、路由切换和产物中的 Markdown 渲染，单纯类型检查或接口200不能证明页面可用。
