# 实施计划

整体一个 PR，每项一个实现 commit。

- [x] 1. 清单声明 `file_openers`
  - Go 插件包解析 `extensions."cn.com.bladeai.agent".file_openers`，非法项只忽略本项
  - Python `read_plugin_display` 读出同一字段，`/api/plugins/catalog` 每项返回 `file_openers`
  - SDK `PluginCatalogEntry` 增加类型
  - Go / Python 单元测试
  - _需求：1.1–1.3_

- [x] 2. Go 打开与调用接口
  - 抽出 `archiveApp` 中的界面读取与校验，供卡片和打开方式共用
  - `POST /api/sessions/{id}/file-openers:open`：路径校验、准入、读取界面、取版本、签发令牌
  - `POST /api/sessions/{id}/file-openers:call`：验证令牌、App 可见性、文件授权只来自令牌、保存时比对版本后原子替换
  - 路由登记与 Go 入口路由边界说明
  - Go 单元测试（令牌、授权、版本冲突、可见性）
  - _需求：3.1–3.5、5.2、5.3_

- [x] 3. SDK：`McpAppFrame` 与客户端方法
  - 从 `McpAppCard` 抽出 `McpAppFrame`，卡片行为不变
  - `SessionsResource.openFileOpener` / `callFileOpener`
  - 类型检查与已有卡片用例
  - _需求：3.1、4.1_

- [x] 4. Web 文件面板接线
  - `PreviewPanel` 的「打开方式」切换、本地记忆、按需启用插件
  - 文件授权模式、`ui/message` 入输入框、`update-model-context` 不支持、工作区变化时重发 `tool-input`
  - 懒加载，生产构建确认首屏不变
  - _需求：2.1–2.5、4.1–4.3、5.1、5.4_

- [x] 5. 验收插件与整体实测
  - `docx-opener-demo` 测试夹具（读取、保存、按 Word 批注着色）
  - 226 上按设计「226 实测」一节走完整路径，记录截图与结果
  - 插件作者说明补充到插件文档
  - _需求：全部_
