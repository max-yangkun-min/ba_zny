# 实施计划

## blade-agent 端

- [ ] 1. 修改路径转换函数
  - 把 `host/src/blade_agent/host/skills/registry.py` 中 `canonical_to_disk` 改成保留斜杠（不再替换为 `__`）
  - 把 `disk_to_canonical` 改成直接返回（无需还原）
  - 旧的扁平命名逻辑直接删除，不保留兼容入口
  - _需求：4、6_

- [ ] 2. 改造遍历逻辑
  - 修改 `registry.py:561` 的 `iterdir()` 单层遍历为两层（先组织目录，再 skill 目录）
  - 跳过组织目录下的 `_common/`，不把它当作 skill
  - _需求：1、2、4_

- [ ] 3. 本地源加载支持组织子目录
  - 修改 `resolve_skill()`：拷贝 skill 目录的同时，把同组织 `_common/` 也拷贝到 `skill_root/<org>/_common/`
  - 同一组织下多个 skill 复用同一份 `_common/`，避免重复拷贝
  - _需求：1、4_

- [ ] 4. registry 下载只支持新格式 zip
  - 修改 `_download_skill()`：解压时把顶层 `_common/` 放到 `skill_root/<org>/_common/`，把每个 skill 目录放到 `skill_root/<org>/<skill>/`
  - 不再处理历史扁平命名（`org__skill/_common/` 这类结构）
  - _需求：3_

- [ ] 5. zip 解压安全加固
  - 检查路径穿越（zip 内出现 `../` 或绝对路径）
  - 检查符号链接是否指向 zip 外位置
  - 限制大小写冲突（统一要求 `_common` 小写）
  - _需求：3_

- [ ] 6. skill 执行时的 Python import 隔离
  - 在 langchain skill tool / bash skill tool 等执行入口，调用 skill 代码前把 `skill_root/<org>/` 临时插入 `sys.path[0]`
  - 调用结束后恢复 `sys.path` 并清理 `sys.modules` 中的 `_common*` 条目
  - _需求：2_

- [ ] 7. API 字段调整
  - `_engine_skills.py:_skill_summary` 与 `_skill_detail` 返回的 `dir_name` 字段值改为 `org/skill` 形式
  - 在字段文档中标注：仅供显示用，前端不应把它当作稳定标识（不应用作 React key、URL 段、缓存键等）
  - _需求：6_

## skill_registry 端

- [ ] 8. 打包输出新格式
  - 修改 `routers/skills.py:download_skill`：zip 顶层放 `_common/` 与若干 skill 目录
  - skill 目录名只保留 skill 名本身（去掉 `org__` 前缀）
  - 旧扁平格式直接换掉，不双写
  - _需求：3_

## 前端 / 类型定义

- [ ] 9. 更新 partner-skill schema
  - 修改 `web/packages/core/src/schemas/partner-skill.ts`：正则 `/^[a-z0-9-]+____[a-z0-9-]+$/` 改为允许 `org/skill` 形式（如 `/^[a-z0-9-]+\/[a-z0-9-]+$/`）
  - _需求：6_

- [ ] 10. 复核疑似引用
  - 确认 `runtime-steps.ts`、`use-output-files.ts`、`SkillVisualization.tsx` 中的 `____` / `step` 解析与 skill `dir_name` 无关（前期调研结论）
  - 如有遗漏，按本期约定调整
  - _需求：6_

## 测试改造

- [ ] 11. 抽辅助函数
  - 增加 `make_skill_disk_path(org, skill)` 辅助函数
  - 38 处把 `org__skill` / `org____skill` 字符串写死的地方改为调用辅助函数
  - 针对旧扁平命名的 dedicated 测试直接删除
  - _需求：4、6_

- [ ] 12. 新增端到端测试
  - 本地源加载：`<org>/_common/` 是否被正确镜像到 skill_root
  - 多组织共存：A、B 两组 skill 同时挂载，各自 `../_common/` 解析正确
  - 新格式 zip 解压成功，目录结构符合预期
  - Python import 隔离：A、B 都有同名 `_common` 模块，各 skill 导入到的是自己组织的版本
  - _需求：1、2、3_

## 文档与发布

- [x] 13. 更新开发者文档
  - 在 skill 编写指南中说明 `_common/` 用法、相对路径约定
  - 标注：避免 import 缓存问题，建议优先用文件方式访问
  - _需求：1、4、5_

- [ ] 14. 同步部署
  - blade-agent 与 skill_registry 同窗口合并、同窗口部署
  - 部署期间下载入口可临时关闭，避免短暂窗口期请求失败
  - _需求：3_
