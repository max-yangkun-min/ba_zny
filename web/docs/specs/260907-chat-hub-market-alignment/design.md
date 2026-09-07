# chat 侧技能/知识库与能力中心市场化对齐 — 设计说明

对应 PR #2319。本文补记该 PR 引入的公共 API 与关键语义决策（按仓库规则，公共 API 变更需设计说明）。

## 背景与目标

能力中心（bh）的技能与知识库已市场化：条目带用户维度的安装状态，知识库有市场上架/安装概念。chat 导航里的技能页、知识库页要对齐这套形态，让非技术用户在 chat 内完成"看见 → 装上 → 用起来"，管理重活（审核、网盘导入、分享、词典）留在能力中心。bh 后端零改动，全部通过 ba 侧只读/薄写透传实现。

## 概念与语义决策（本 PR 的判定基准）

- **技能 = 能力中心里用户维度的概念**。内置 skill 是平台能力，与用户装不装无关，永远不出现在技能页（页面与 `lib/skill-cards.ts` 注释均有此边界）。`/` 菜单不归本设计管、保持原状。
- **安装 = hub star**。`is_installed` 是唯一的安装状态来源；`preinstalled` 只是"平台预置精选"标记，预置技能可被卸载，卸载后 use 链路（`installed_only=True`）只能拿到占位 SKILL.md、必须重装。技能页与 `/` 菜单搜索（`registry.search_hub`）统一按此判定。
- **`is_installed` 三态**：hub 匿名降级/统计抖动时为 null（未知），不打徽章、不冒充"未安装"引导重复安装，点击按已安装语义使用。
- **知识库安装是收藏不是所有权**：`installed=true`（bh 语义：自己的库恒 false）的库详情页只读，写操作（上传/重建/删除）不展示。
- **点击即装**：未安装的技能/市场知识库点击时先真的安装（同步用户级接口），成功后刷新相关缓存再进对话；不再是"摆个药丸等发送时由智能体安装"。

## 新增公共 API（全部为 ba → bh 透传，用户 registry PAT 鉴权）

| 路由 | 上游 | 说明 |
|---|---|---|
| `GET /api/skill-store/catalog?limit=` | `GET /api/skills` | 商店全量目录，透传 total 与逐条 is_installed/preinstalled；ok=false 表示未拿到结果（未配置/无凭证/上游失败），前端据此展示可重试错误态而非空商店。放 `/api/skill-store` 命名空间，避免占用 `/api/skills/{skill_id:path}` 的合法技能 id "store" |
| `POST /api/skill-store/install` | `POST /api/me/skills/{org}/{name}/install` | 用户级安装（star），不依赖会话 |
| `GET /api-registry/kb?scope=` | `GET /api/kb?scope=` | scope 白名单 default/mine/installed/market/all；default 与 @ 联想同口径 |
| `POST /api-registry/kb/{id}/install` | `POST /api/kb/{id}/install` | 安装（收藏）市场库 |
| `GET /api-registry/kb/{id}` / `/{id}/documents` | 对应 GET | 详情与文档列表 |
| `POST /api-registry/kb/{id}/upload` | `POST /api/kb/{id}/upload` | multipart 原样流式转发：Content-Length 预检 + 200MB 流量闸（与 hub_kb 同值），不经 FastAPI 解析落盘；保留上游状态码（202=已入队） |
| `POST /api-registry/kb/{id}/documents/{doc}/refresh` | 同名 | 保留上游状态码（202/200 语义不同）与 204 空体成功 |
| `DELETE /api-registry/kb/{id}/documents/{doc}` | 同名 | 删除文档 |

以上 KB 路由同时注册 `/api/registry` 无连字符前缀（与既有 kb 列表路由一致）。

## 与既有会话级代理（hub_kb.py）的关系

`hub_kb.py` 是会话作用域（`/api/sessions/{id}/hub/kb/...`，供沙盒内 CLI），本设计的路由是用户作用域（导航页面，无会话）。两者转发约定已对齐（204/空体成功、202 透传、上传流式+体量闸同机制同上限）。转发 helper 的代码级收敛作为后续独立 PR 处理，不在本 PR 内扩散改动面。

## 不做什么

- 不做技能卸载/评分、知识库建库/卸载/上架下架/网盘导入/切片查看/分享（留能力中心；库设置与上架下架是否搬入待产品决定）。
- 不加任何版本协商（仓库红线）；旧前端+新后端与反向均兼容（新字段可选、未知 scope 422）。
- bh local 模式（无 gitea）下 is_installed 恒 False 且无安装端点，该模式主要用于 mock/开发，暂不做模式信号。
