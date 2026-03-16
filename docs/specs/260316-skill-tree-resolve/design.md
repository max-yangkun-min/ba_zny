# 技术设计

## 架构概览

改动范围小，涉及两个文件：

1. **`skill_registry.py`** — 新增 `build_skill_tree()` 方法，递归解析 `[[...]]` 引用并生成层级编号的树结构字符串
2. **`executor/tools.py`** — 在 `get_skill_content_impl` 中调用该方法，将结果作为 `skill_tree` 字段加入 JSON 响应

## 详细设计

### `SkillRegistry.build_skill_tree(skill_name: str) -> str | None`

- 解析技能正文中的所有 `[[...]]`，按出现顺序、同一父节点下去重
- 递归展开每个引用的子技能
- 用 `visited: set[str]` 跟踪当前递归路径，检测循环引用
- 循环引用标记格式：`1.2 敌情分析 -> 战场态势获取`（箭头指向已访问的祖先）
- 不存在于注册表中的引用直接跳过
- 返回多行字符串，无引用时返回 `None`

输出示例：
```
1 战场态势获取
1.1 战场全局概览获取
1.2 部队位置信息获取
1.3 态势快照生成
2 任务分析
2.1 上级命令解析
2.2 任务分解
```

### `get_skill_content_impl` 修改

在返回的 JSON dict 中，如果 `skill_tree` 不为 None，则添加该字段。

## 测试策略

- 单元测试 `build_skill_tree`：无引用、单层引用、多层引用、循环引用四种场景
