# S1 文件工具契约

切流后继续由 runner 的文件工具边界负责候选内容和结果语义，执行环境只负责文件与元数据落盘。

- `Write` 和 `Edit` 对 `skill_data/SKILL.md` 共用旧技能格式校验：YAML frontmatter、非空 name/description、必选章节和 Mermaid flowchart。无效 Write 零写入；Edit 在内存中验证候选后才写，保留旧失败反馈且不再需要先破坏文件再回滚。其他目录的 SKILL.md 不受技能编辑器规则约束。
- `workspace:changed` 只使用文件边界生成的 workspace-relative `changed_paths`。根外文件保留刷新信号但省略路径；绝对 `path` 仍是工具结果元数据，loop 不再把它当 UI 缓存键。覆盖现有 POSIX、Windows drive 和 UNC 路径。
- `Write.tags` 复用文件管理已有正规化，空结果默认为 `AI 生成`。sandbox adapter 在现有 `write_file` 请求中携带可选 tags，Linux 沙盒执行端在同次调用中写 xattr；Edit 不发送 tags，保留原标签。native adapter 不发送此字段，不要求用户电脑升级，也不增加其标签能力。xattr 不支持或权限不足仍按旧行为尽力处理，其他错误正常反馈。

验收使用 Python 旧 validator 与 Go 共用的静态样例、公开工具调用的零写入/有效反馈、路径矩阵、真实 sandbox TCP/xattr 和 native wire 例外。未新增 Python 回调、额外元数据 RPC、状态机或通用工具框架。
