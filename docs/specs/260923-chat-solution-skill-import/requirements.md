# 需求：对话 Solution 导入 BH Skill

## 简介

客户只维护对话 Solution。对话入口传现有 Hub `solution_ref` 创建会话；任务入口不传客户的对话 Solution ID，继续使用 BA 原有能力。客户管理机构、发布者与对话目录，BA 只负责按 Solution 清单准备会话 Skill。

## 需求 1：新会话导入

**用户故事：** 作为客户业务服务，我想传一个对话 Solution ID 创建会话，让该会话获得清单中已有的 BH Skill。

### 验收标准

1. 当新会话指定 Hub Solution 时，如果其顶层或所选角色的 `imported_skills` 含完整 `org/slug` ID，那么 BA 应使用会话所有者的 BH 凭证按该 ID 下载 Skill 到会话 Skill 目录。
2. 当 Skill 只存在于 BH、不存在于 BA 本地 Registry 时，BA 应允许加载 Solution，并在创建会话时完成下载。
3. 当用户无读取权、ID 无效或下载失败时，BA 应使创建会话失败，不得用本地同名 Skill 代替。
4. 当请求提供用户凭证时，BA 应优先使用该凭证；当后台路径没有请求凭证时，BA 应读取已保存的会话所有者 BH PAT。

## 需求 2：会话范围

**用户故事：** 作为对话用户，我想让已创建会话持续使用当时的 Skill 内容，不受随后目录调整影响。

### 验收标准

1. 当客户更新对话 Solution 后，已有会话应继续使用其保存的 Solution 与 Skill 快照；新会话使用当前版本。
2. 当对话 Solution 设置 `skill_tools_enabled: false` 时，运行时 BH Skill 操作应沿用现有关闭行为，已导入会话的 Skill 仍可使用。
3. 当任务入口不传客户对话 Solution ID 时，BA 应保持原有 BH 搜索行为，不新增运行时 Skill 名单限制。

## 需求 3：现有入口与失败处理

1. 当 Solution 编辑器创建或重新绑定测试会话时，如果所选角色导入 BH Skill，那么应使用该用户的 BH 凭证；下载失败不得删除已有可用 Skill 快照。
2. 当异步服务入口创建带导入 Skill 的 Solution 会话时，下载过程不得阻塞 Python 事件循环。
3. 当 Solution 没有导入 Skill，或只有其他角色声明导入时，当前会话创建不得额外查询 BH 凭证。
