# 实施计划 · 百变BA 三期「单位定制」

需求见 [requirements.md](requirements.md)，设计见 [design.md](design.md)。每个任务对应一个实现 commit；PR 组织见设计第 16 节。

2026-11-24 重定后，三个 PR 都已有实现，按下面的「改造」就地修改，不另开 PR。每个任务的「改造」列的是相对已有实现要增、删、改的部分。

## PR-A #4712 单位层与皮肤

- [ ] 1. 单位底版的解析、存储与合成（#4702）
  - 保留：三档信任 `Parse`；`__platform__` 存储；全员广播；`locks.hidden` 不可覆盖；`set` 操作；`strings` 合并
  - 改造：
    - 允许矩阵按设计第 2 节收紧：单位底版去掉 `brand`、`persona`、`hooks`、`collections`、`triggers`；皮肤只保留 `hide`/`show`/`move` 与外观
    - 不允许的字段从「拒绝」改为「忽略并列入预览清单」（内置包仍报错）
    - 删除 `landing`（解析、合成、profile、Web 跳转）；内置皮肤去掉 `landing`
    - 撤掉 `assets/` base64 图片约定
    - 单位底版新增 `styles.unavailable`、`miniapps` 字段（`miniapps` 本任务只解析和保存，合成在任务 8）
    - 合成顺序按设计第 4 节；暂停时的皮肤选定规则
    - `source=library` 改为 `source=style`
    - 单位底版版本保留最近 20 个
    - 二期用户包下线（需求 8）：删除 `POST /api/packs`、`/api/packs/{name}/enable|disable` 与 SDK `packs.save`/`enable`/`disable`，合成不再读 `source=user`；`Trust` 去掉 `user` 档；`/api/packs/{name}/records|events|sessions/by-tag|hook-key` 不变
  - _需求：1.1、1.4、2.2、4.9、8.1–8.3；不变量 U1、U2、U9_

- [ ] 2. 单位管理接口、权限单点、暂停与交付工具（#4703）
  - 保留：`canManageUnit` 唯一权限判断；`GET`/`PATCH /api/admin/unit`；导出
  - 改造：
    - 删除 `rollback`、版本历史列表、概览页签与修改记录
    - `enable`/`disable` 改为 `pause`/`resume`，语义按需求 1.4
    - 导出改为 `blade-unit/1` 格式（单位底版 + 单位上传的皮肤和小程序）；新增 `import`，带 `dry_run` 差异预览
    - 运营中心「单位定制」页面外框：标题、状态、暂停开关、交付工具菜单、四个页签（入口、文案、皮肤、小程序）、保存栏与未保存标记、各页签「恢复默认」
    - 运营中心侧栏：加「品牌与 Logo ↗」，删除「导航配置」「访问统计展示」入口
  - _需求：1.1–1.9；不变量 U5_

- [ ] 3. 皮肤：默认、统一、可选与上传（#4704）
  - 保留：`default_style`、`locks.style`、解锁后恢复个人选择、`reset` 回到单位默认
  - 改造：
    - `/api/admin/library` 改为 `/api/admin/styles`，上传带 `dry_run` 预览（隐藏项、外观、忽略项）；与内置重名拒绝；移除后使用者回到默认皮肤
    - `styles.unavailable`：成员列表过滤；正在用的成员回到默认；默认或统一皮肤不能设为不可选
    - 管理员「皮肤」页签：默认 / 统一、皮肤列表（来源、隐藏项、在用人数、可选开关、移除）
    - 成员「设置 → 皮肤」：文案「风格」改「皮肤」；单位默认、单位提供标签；统一时只显示一张；「回到单位默认皮肤」
    - 小改动：列出单位开放的全部入口，`show` 可打开皮肤收起的入口，不能打开单位关掉的
    - 成员上传入口不提供
    - `customize-ba` 技能与 `pack_*` 平台工具改用「皮肤」说法
  - _需求：4.1–4.11；不变量 S2、S4_

## PR-B #4716 入口与品牌

- [ ] 4. 品牌留在 BO（#4705）
  - 保留：场景名称（软件工厂、技能开发）读 BO 配置的修正；色系与皮肤外观的优先级
  - 改造：删除单位包 `brand` 的合并、`AssetHandler` 的单位图片分支、运营中心「品牌」页签及其测试
  - 逐个核对设计第 13 节的品牌显示入口只读 BO，没有写死
  - _需求：7.1–7.3；不变量 U3_

- [ ] 5. 导航配置并入「入口」（#4706）
  - 保留：Alembic 一次性迁移与只读备份、降版恢复；Python `admin_nav.py`、`nav_config.py`、`navTabs` 与 Go `NavTabs` 下线；Web 从 profile 读导航
  - 改造：
    - 页签改名「入口」，按原型分三块：左侧导航（内置入口改名后显示原名）、输入框「更多」、侧栏角标
    - 访问统计开关并入侧栏角标，读 profile 里 `sidebar.visits`；删除 Python 原有开关的管理入口
    - 说明文字：这里的名字、图标、外链和快捷按钮对所有皮肤生效；小程序入口见「小程序」页签
  - SQLite 与 226 临时 PostgreSQL 各复验一次迁移
  - _需求：2.1、2.2、2.5–2.8；不变量 S3_

- [ ] 6. 外链与快捷按钮（#4707）
  - 保留：`link`、`action` 组件；`nav-tabs.ts` 按 `kind` 分派；`ComposerPlacement.extra` 先进 SDK
  - 改造：`link`、`action`、`set` 只在单位底版生效，皮肤与小程序里的列为忽略项；界面上「动作按钮」统一叫「快捷按钮」
  - _需求：2.3、2.4、2.6_

## PR-C #4715 文案与小程序

- [ ] 7. 文案表（#4708）
  - 保留：原版清单 `strings`、`useCopy`、可隐藏键不渲染、已覆盖的页面
  - 改造：只有单位底版的 `strings` 生效；接受 `{产品名称}` 占位；「文案」页签的场景名称说明链到 BO
  - _需求：3.1–3.7_

- [ ] 8. 小程序：安装、开放、入口与作用范围（#4709）
  - 保留：右侧面板包页面、`PackFrame`、`blade:pack:context`
  - 改造：
    - 新 `kind: miniapp` 的解析：`nav`、`right` 各最多一个页面；不允许的字段忽略并列入预览
    - 内置案件台、圆桌讨论室移到 `builtin/packs/miniapps/`，去掉 `layout`、`appearance`、`landing`，默认不开放
    - `/api/admin/miniapps` 安装（`dry_run` 预览）、更新、移除（数据保留）
    - 合成：按单位底版 `miniapps` 顺序加入开放且未被成员关掉的小程序；左侧导航小程序分组（桌面与手机）；右侧页签在所有对话出现
    - 人设、命令钩子、触发器改按对话归属（设计 4.1）
    - 成员 `PUT /api/me/miniapps/{name}/hidden`；设置页「单位开放的小程序」开关；成员关掉时暂停其触发器
    - 管理员「小程序」页签：列表、拖动排序、开放 / 不开放、移除、安装预览
    - 不可用小程序的深链回到首页并提示
    - 交付工具补全小程序：导出带上单位安装的小程序文件，导入时按小程序安装规则预览与安装（PR-A 只导出空数组、遇到小程序包整体拒绝）
  - _需求：5.1–5.11；不变量 U6、U7、U8_

- [ ] 9. 桥接的对话能力与整体验收（#4710）
  - 保留：`session.create`、`session.send`、`session.status`、`session.open`、`nav.open`；归属走 `pack_route`；`sessions` 适配器
  - 改造：测试包「待办侧栏」改成小程序「待办助手」；用内置案件台接一个真实用例（左侧看板 + 右侧页签）
  - 226 整体验收：设计第 15 节端到端场景全部走一遍，记录证据
  - _需求：6.1–6.6；不变量 U6、I1–I5_
