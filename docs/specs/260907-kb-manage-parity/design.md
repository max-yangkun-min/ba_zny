# chat 知识库补齐管理闭环：新建 / 库设置与上架 / 网盘导入

对齐 bh 知识库页在 #2319 之后仍缺的三块（验收反馈）：列表页不能新建、
详情页没有设置和上架入口、添加文档不能从网盘导入。

## 原则（延续 #2319）

- bh 后端一行不改；ba 只做薄转发（`server/routes/registry.py`，双前缀
  `/api-registry` + `/api/registry`），字段校验、配额、权限全部交给 bh。
- 管理员审核（批准/驳回/强制下架）留在能力中心，chat 侧不做。
- 切片查看、分享也继续不做。

## bh 语义要点（照搬，不发明）

- **上架不是 visibility 写字段**，是状态机：`private →publish→ pending
  →管理员批准→ public`；`unpublish` 把 pending/public 拉回 private；状态
  不符 bh 回 409。驳回原因记在 `reject_reason`，回到 private 后仍展示。
- **PATCH /kb/{id}** 只管 name/description/auto_search/agent_hint/
  chunk_mode/user_dict；改 chunk_mode 或 user_dict 时 bh 静默重建全库索引
  ——UI 上要提示。
- **网盘导入是一次性拷贝**：`POST /kb/{id}/documents/from-bos`
  （body={paths}，≤50 项，目录递归展开，bh 侧限深 5 层/200 文件），文档
  记为 `source_type=bos`；`POST /kb/{id}/refresh` 按 mtime+size 把网盘
  来源的文档重拉一遍（#2319 里因为没有导入被下掉的按钮，这次带着正确
  语义回来）。浏览网盘走 `GET /kb/bos/files?path=`（bh 再代理 Blade OS，
  未接 OS 时 503）。

## ba 改动

- 后端：`_proxy_json_write` 支持 JSON body；新增转发 POST/PATCH/DELETE
  `/kb`、publish/unpublish、DELETE install（卸载）、bos/files、from-bos、
  refresh、documents/{id}/reindex。from-bos 和 refresh 在 bh 侧是同步拷贝
  完才响应，用 120s 上传级超时（10s 必然 504）。错误体拆出 bh 的 detail
  再转发，不把整串 JSON 泄给用户。测试只测转发契约（body/token 原样、
  状态码不坍平、detail 拆包、path 编码）。
- 单文档"重建索引"分流：bh 的 documents/{id}/refresh 已改为"从网盘重
  拉"（对上传件 409），上传件走新转发 reindex，网盘件走 refresh。
- 前端：`KbSettingsDialog`（新建/编辑共用，字段同 bh KbCreateDialog）、
  `NetdiskFilePicker`（面包屑 + 勾选文件/目录，50 上限）；列表页"新建
  知识库"（创建即进详情页）；详情页"添加文档"下拉（上传/网盘选择/网盘
  刷新）+ "更多操作"菜单（设置/上架状态动作/两步确认删库）+ 上架状态
  徽章与驳回原因展示。`installed=true` 的库保持只读，一概不出现这些入口。

## 本 PR 不做什么

- 管理员审核（approve/reject/takedown）、待审列表。
- 切片查看、分享、`hub_kb.py`（会话侧转发）的同步扩展——那是智能体
  运行时通道，管理操作是人操作的界面能力（收敛见 #2384）。
- 客户端按扩展名过滤网盘文件（bh 靠 /api/runtime 下发扩展名表；ba 不再
  多开一条转发，不支持的文件由导入响应的 errors 逐条报出来）。
