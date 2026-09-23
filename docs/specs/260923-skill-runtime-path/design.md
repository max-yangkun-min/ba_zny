# 会话 Skill 路径统一

## 问题

会话 Skill 的文件存放在服务端用户目录，并挂载到当前运行环境。系统提示词已把 `SKILL.md` 显示为运行环境路径，但 `blade hub skill use` 和会话 Skill 列表分别从 `SkillMeta.md_path` 推导或直接返回路径。在 Skill 根目录不位于工作目录下时，前者可能返回服务端路径；后者总是返回服务端路径。智能体按这些路径查找同目录的脚本和资源会失败。

## 设计

- `SkillMeta.md_path` 继续表示服务端真实文件，供服务端读取和同步使用。
- 对外展示会话 Skill 路径时，以会话 Skill 根目录计算相对路径，再拼到该会话运行环境的 Skill 根目录。系统提示词、Skill use 结果、会话 Skill 列表共用这一转换。
- 沙盒会话显示 `/root/.blade/runtime/<session_id>/skills/...`；daemon 会话显示对应设备的原生路径。内置容器 Skill 已持有运行环境路径，保持原样。
- daemon 路径优先取当前连接；没有本地 WebSocket 的 HTTP worker 从已读取的会话运行时绑定推导设备 Home，旧绑定缺少初始工作目录时再查持久化的 daemon 实例记录。正常对话构建不增加一次同步数据库查询。若设备未提供路径，则省略路径，不回退成沙盒路径。
- 全局 Skill 列表和详情没有会话上下文。对于服务端来源的 Skill，其 `path` 返回空字符串；进入会话后才提供可读取的路径。Skill ID、描述和正文不受影响。
- 只映射确实位于会话 Skill 根目录下的文件。其他来源沿用已有的工作目录或运行时挂载映射；无法确定运行时路径时不返回服务端路径。

## 验证

- 回归覆盖 Skill 根目录与工作目录分离、Skill 内包含脚本、`use_skill` 与 `hub skill use` 两个入口，并分别检查沙盒和 daemon 路径。另模拟 HTTP worker 没有 daemon 连接，但能读取持久化实例记录。
- 检查系统提示词原有路径测试、全局列表不泄漏服务端路径，以及相关 Python 测试和 Ruff。
