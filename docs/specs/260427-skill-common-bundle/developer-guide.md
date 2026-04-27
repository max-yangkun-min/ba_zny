# Skill 开发者指南：组织级 `_common/` 目录

## 什么时候使用 `_common/`

当同一个组织下有多个 skill 需要共享代码或资源时，可以把这些内容放在组织根目录的 `_common/` 目录中。常见内容包括通用 Python 工具函数、prompt 模板、配置文件、示例数据等。

`_common/` 只在同一个组织内共享，不用于跨组织复用。

## 目录结构

开发态的目录结构如下：

```text
<organization_root>/
  _common/
    utils.py
    prompts/
  skill_a/
    SKILL.md
  skill_b/
    SKILL.md
```

session 启动后，skill_root 下也会保持同样的相对结构：

```text
skill_root/
  <org>/
    _common/
      utils.py
      prompts/
    skill_a/
      SKILL.md
    skill_b/
      SKILL.md
```

也就是说，开发时的 `<organization_root>/_common/` 与运行时的 `skill_root/<org>/_common/` 都和具体 skill 目录平级。skill 内部不需要区分这两种环境。

## 引用方式

skill 内部使用相对路径访问 `_common/`：

```python
with open("../_common/prompts/system.txt", encoding="utf-8") as file:
    system_prompt = file.read()
```

如果 `_common/` 中放的是 Python 代码，也可以这样导入：

```python
from _common import utils
```

更推荐优先使用文件路径方式访问 `_common/` 中的资源，例如 `open("../_common/prompts/system.txt")`。这样最直观，也能减少 Python import 缓存带来的问题。

## 不要硬编码组织名

skill 内部只写 `../_common/<file>`，不要写成 `../<org_name>/_common/<file>`。

这样 skill 从一个组织移动到另一个组织时，不需要修改内部路径。

## Python import 注意事项

Blade Agent 执行 skill 时，会临时把当前组织目录加入 `sys.path[0]`，让 `from _common import utils` 这类导入优先解析到当前组织的 `_common/`。执行结束后，系统会恢复 `sys.path`，并清理 `_common*` 相关模块缓存，避免同一个 session 中多个组织的 `_common/` 互相串扰。

不过，如果 skill 内部把 `_common.xxx` 导入后的对象长期保存起来，跨组织调用时仍然可能拿到旧引用。写 skill 时应尽量避免长期持有 `_common` 模块对象；如果只是读取模板、配置或小型资源，优先使用 `open("../_common/...")` 这类文件路径方式。

## 大小写

目录名必须写成小写 `_common/`。

macOS 默认文件系统通常大小写不敏感，`_Common/`、`_COMMON/` 和 `_common/` 可能被当作同一个目录，混用会导致本地正常但打包或部署后出错。
