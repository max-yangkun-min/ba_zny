# 技术设计

## 架构概览

迁移沿用现有 `LocalProjectRepository`，不恢复 Gitea PR 客户端或双写链路。项目表新增两个兼容字段：

- `code_source`：`gitea` 或 `local_git`；新项目默认 `local_git`。
- `source_repo_url`：保留老 Gitea clone URL；迁移后不清空。

SQLite 启动兼容逻辑会识别老表中的 `gitea_repo/gitea_host`：有老 Gitea 仓库记录的项目初始化为 `gitea`。PostgreSQL 使用 Alembic 增加同名字段。

```mermaid
flowchart LR
    UI[项目卡片迁移按钮] --> API[迁移 API]
    API --> Store[项目代码源记录]
    API --> Migration[LocalProjectRepository 迁移]
    Migration --> Gitea[Gitea Git URL]
    Migration --> Temp[临时 bare repo]
    Temp --> Local[用户目录 canonical bare repo]
    Migration --> Worktree[项目工作目录 origin]
```

## 迁移流程

1. 读取认证用户下的项目，确认代码源为 `gitea`；已是 `local_git` 且 canonical bare repo 存在则幂等成功。
2. 从项目迁移记录或工作目录现有 origin 解析 Gitea URL。
3. 在 `<user_home>/projects/.repos/` 下创建同文件系统临时 bare repo。
4. 只 fetch `+refs/heads/*:refs/heads/*` 与 `+refs/tags/*:refs/tags/*`，不拉取 PR 专属 refs。
5. 运行 `git fsck --no-dangling`；通过 `git ls-remote --refs --heads --tags` 与本地 `for-each-ref` 逐 ref 比较 SHA。
6. 通过 `git ls-remote --symref <url> HEAD` 获取默认分支并校验 SHA。若默认分支不是 `main` 且源端没有冲突的 `main`，保留原分支并创建同 SHA 的本地 `main`，将 bare `HEAD` 设为 `main`；若源端 `main` 指向不同历史则拒绝迁移。
7. 安装现有 pre-receive/post-receive hooks，并记录迁移来源 URL。
8. 首次迁移通过原子 rename 把临时目录发布为 canonical bare repo；重试时在项目锁内安全同步已有、由迁移创建的仓库。
9. 检查工作目录 `git status --porcelain` 和 HEAD。dirty 时返回 `worktree_dirty`；clean 但 HEAD 与已校验的 Gitea 默认 SHA 不同时返回 `worktree_diverged`。两种情况都保留 bare repo，但不切换项目记录或 origin。
10. clean 时先把项目记录切为 `local_git`，再把 origin 改为本地 `file://` URL；origin 失败则回滚项目记录，数据库失败则不修改 origin。

## 原子性与幂等性

- 临时仓库与最终仓库位于同一父目录，首次发布使用目录 rename。
- 最终仓库写入 `blade.migrationSource` 配置，只有来源一致的迁移仓库允许在重试时同步；未知已有仓库返回冲突，不覆盖。
- Git 镜像、校验、hooks 均完成后才允许修改项目记录。
- 项目记录切换与 origin 修改采用补偿事务：任一步失败时恢复 `gitea` 与原 origin。
- 路由按 project id 和认证用户推导所有路径，不接收客户端仓库路径。

## 鉴权

HTTP(S) Gitea 优先使用老项目保存的 PAT，其次使用用户或平台环境桶中的 `GIT_PASSWORD/GIT_ACCESS_TOKEN/GITEA_TOKEN`。凭证通过 Git `http.extraHeader` 传入子进程，不写入 URL、Git config、日志或 API 响应。SSH URL 继续使用部署环境已有 SSH 配置。

## API 设计

`POST /api/agent-board/projects/{project_id}/migrate-to-local-git`

成功响应：

```json
{
  "state": "migrated",
  "message": "已迁移到本地代码库",
  "code_source": "local_git",
  "source_repo_url": "http://gitea.example/org/repo.git",
  "repo_url": "file:///root/projects/.repos/p-1.git"
}
```

工作目录 dirty 时返回 HTTP 409，响应 detail 包含 `state=worktree_dirty` 和用户可读提示；此时 bare 仓库保留供下次重试。

## 测试策略

- host 单元测试覆盖分支、标签、默认分支、hooks、临时仓库清理与 dirty 工作目录。
- store 测试覆盖新项目默认值、老 SQLite 字段回填、代码源条件切换。
- route 测试覆盖认证隔离、成功迁移、dirty 409 和重复迁移。
- 前端通过 typecheck 与 Biome 校验按钮、请求和错误提示。

## 安全与范围

- 所有 Git 命令使用 argv，不经过 shell。
- 凭证不持久化到新字段，不返回前端。
- 不迁移或删除 PR、评论、审批和 Gitea 仓库。
- 不新增环境变量，不增加迁移状态机或后台任务。
