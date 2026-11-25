# 实施计划

整体一个 PR，基于 `feat/baibian-unit-c`（三期 PR-C）；三期合并后改 base 到 main。每个任务一个实现 commit。

- [ ] 1. 开放接口清单与接口声明
  - `ba/internal/pack/permissions.go`：分组、业务标签、路由；契约测试
  - 清单 `permissions` 字段与安装/导入校验；profile 输出解析结果；预览与升级差异；单位定制安装确认展示
  - _需求：2、3；设计 §2_

- [ ] 2. 桥接接口调用通道、模型调用与频率保护
  - `api.request`、`llm.complete`；路径校验与匹配；频率限制与短时缓存；`PackFrame` 接线；类型导出
  - _需求：1、4、5；设计 §3、§4；前置：任务 1 的 profile `permissions`_

- [ ] 3. 页面写自己的记录
  - 记录写入/删除 REST（服务端四项校验）、复用 lazy 工具写入函数；桥接 `records.upsert/delete`
  - _需求：6；设计 §5；前置：任务 1 的 `records.write`_

- [ ] 4. 智能体任务完成通知与对话归组
  - `session_finished` 推送；会话列表 `pack` 字段；桌面侧栏与手机抽屉按小程序折叠
  - _需求：7；设计 §6、§7_

- [ ] 5. 开发文档、样例小程序与整体验收
  - 开发指南、四个样例、真实浏览器双身份验收、性能证据
  - _需求：8、9；设计 §8、§10；前置：任务 1–4_
