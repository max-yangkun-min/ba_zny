# 实施计划

- [x] 1. 建立 BA 服务端点领域模块
  - 定义固定服务名、新环境变量映射和 `ServiceNotConfigured`
  - 旧变量不再兼容，缺少必需新变量时明确失败
  - 实现公开端点文件校验、生产防泄漏和开发投影
  - _需求：1、2、4_

- [x] 2. 迁移 BA 后端消费者
  - 迁移 Hub/Skill Registry 地址入口
  - 迁移 Blade OS 客户端和用户目录解析
  - 迁移 OAuth license 客户端与生产启动守卫
  - 让应用分析优先使用公开 `services.agent`
  - 保持沙箱与 daemon 的 `BLADE_API_URL` 语义不变
  - _需求：1、4、5_

- [x] 3. 暴露同源公开配置
  - 新增公开 `GET /config.json`
  - 启动期校验显式配置文件
  - 为配置和入口 HTML 设置 `Cache-Control: no-store`
  - 贯通 FastAPI、cluster Nginx 和 mess Nginx，确保生产 Nginx 直接 alias 同一文件
  - _需求：2_

- [x] 4. 增加 agent-client 公共能力
  - 增加端点类型、加载器和服务 URL 解析器
  - 从包入口导出公共 API
  - 补充边界测试
  - _需求：2、3_

- [x] 5. 迁移 BA Web 消费方
  - 在页面挂载前加载端点快照
  - Blade OS 跳转优先读取 `services.os`
  - BladeHub 引导优先读取 `services.hub`
  - Vite 开发服务器代理 `/config.json`
  - 保留现有 BA 自身 API 与 Socket.IO，删除跨服务地址 fallback
  - _需求：3、5_

- [x] 6. 验证并准备交付
  - 运行相关 Python 测试与 lint
  - 运行 agent-client 测试/typecheck 和 Web typecheck/build
  - 更新任务状态，检查 diff 与范围
  - 检查最终 diff、公共 API 报告和交付边界
  - _需求：1、2、3、4、5_

- [x] 7. 向智能体注入双映射平台服务上下文
  - 增加 `tile` 内部与公开服务名
  - 每轮为根智能体、fork 子智能体和 token 估算构造相同的 `platform-services`
  - 保留当前请求完整 origin，移除跨会话最近地址对平台服务推导的影响
  - _需求：6.1-6.7_

- [x] 8. 迁移浏览器认证与内置 Skill
  - 浏览器认证使用内部回连、公开 Agent 地址和当前请求 origin，不再固定拼 `8020`
  - 地图 Skill 优先使用 `services.tile`，仅在 HTTP 旧拓扑下验证 `30022` 候选
  - Agent 前端接入 Skill 优先使用 `services.agent`，缺失时使用当前请求 origin
  - _需求：6.4-6.8_

- [x] 9. 验证平台服务上下文
  - 覆盖内部/公开分离、运行期公开配置刷新、请求来源端口、根/子/token 三条 Prompt 路径
  - 覆盖浏览器认证地址去重与地图/Agent Skill 静态契约
  - _需求：6_
