# 个人助手标题显示与编辑贯通

关联 #3767。侧栏已使用共享标题语义，但详情标题、编辑框、分组引用与 Solution 展示仍直接使用 intent，导致内部 personal-agent ID 外露；编辑后直接覆盖还会破坏角色识别。

所有用户标题消费复用 getSessionTitleWithoutInternalId，编辑保存复用 withPersonalAgentIntentPrefix。覆盖两种全局标题、移动聊天、分组标题编辑/引用、Solution 列表与工作区标题、任务提醒。提醒原有 SDK 归属过滤不变；Solution 工作区将 intent 作为原始会话输入的路径保持原样，不把展示裁剪写回业务数据。

两个真实标题组件回归验证显示、编辑初值与保存前缀，提醒测试验证不露内部 ID；既有 helper 测试保留普通标题/角色与缺标题语义。无 SDK 协议、数据库、权限或迁移变更，不新增解析逻辑。

组合回归补充：session-list-utils 直接引用纯 session-utils 叶子模块，避免经组件聚合导出引入 SessionDetail、artifact-reveal 与 UI store 的主题监听初始化。标题展示/编辑只需要纯函数，不依赖浏览器状态。现有 ChatGroupPage、SkillEditorHomeNavigation 用例覆盖这一加载边界，标题组件回归不再添加 matchMedia 替身。
