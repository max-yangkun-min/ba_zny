# 代码审查记录

## 真实问题

### 1. 严重度：高

**问题：** `os_app_id` 对超长但字符合法的 `session_id` 只截断不加哈希，两个前 54 位相同的会话会生成同一个 Blade OS 应用 ID，导致图标覆盖、下线误删或对账误判。

**证据：** [server/src/blade_agent/services/app_publish.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/majestic-munching-boole/server/src/blade_agent/services/app_publish.py:67)；覆盖测试见 [tests/test_app_publish_service.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/majestic-munching-boole/tests/test_app_publish_service.py:118)。

**处置：** 已修。发生规范化变化、首字符非法或长度超过明文上限时统一追加短哈希，保证截断后仍区分不同原始 `session_id`。提交：`6e97eed2 fix: 避免超长应用图标ID冲突`。

### 2. 严重度：中

**问题：** Blade OS install 失败后，为清空 `os_app_id` label 再执行一次蓝绿部署是多余复杂度。`os_app_id` 由 `session_id` 确定性生成，保留 label 无害：下线按它 delete 是幂等的；对账以 `registered - alive` 删除孤儿，未注册的 ID 不会出现在 registered 集合里。二次部署反而会无谓重启用户应用，并增加端口重分配/部署失败风险。

**证据：** [server/src/blade_agent/services/app_publish.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/majestic-munching-boole/server/src/blade_agent/services/app_publish.py:241)；覆盖测试见 [tests/test_app_publish_service.py](/Users/yangliu35/code-space/blade-agent/.claude/worktrees/majestic-munching-boole/tests/test_app_publish_service.py:288)。

**处置：** 已修。install 失败时保留已上线容器和确定性 `os_app_id` label，仅返回 `os_registered=false` 与原因。提交：`1c9c82ab fix: 避免图标注册失败后重复部署`。

## 仅记录

无。未发现需要记录但不修的真实风险；端口、蓝绿替换、对账、归属校验、服务 token 注入边界和异常路径按当前需求可接受。

## 第 3 点结论

结论：清空 `os_app_id` label 的蓝绿重建是多余且有害的复杂度缺陷，已删除。保留确定性 `os_app_id` label 不会导致下线误删或对账误删。

## 需求覆盖

对照 `requirements.md` 的验收标准，当前分支已覆盖 CLI 发布/状态/下线、清单校验与快照、同镜像部署、Blade OS 可选集成、按用户隔离的管理页、label 真相源、对账、端口分配和重发替换；未发现漏实现项。

## 验证

- `uv run pytest tests/test_app_publish_service.py host/tests/test_deploy_manager.py`
- `uv run ruff check host/src/blade_agent/host/deploy host/src/blade_agent/host/sandbox/container_spec.py server/src/blade_agent/services/app_publish.py server/src/blade_agent/services/blade_os_client.py server/src/blade_agent/server/routes/published_apps.py tests/test_app_publish_service.py host/tests/test_deploy_manager.py`
