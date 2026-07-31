# 实施计划

- [x] 1. 审计现有加密链路与源码依赖
  - 盘点两套 Dockerfile、CI、Git hook 和本地检查中的 PyArmor 配置
  - 搜索按路径读取、复制、AST 分析和动态导入的 Python 文件
  - 确认 `core`、`host`、`server` 的原生编译候选范围
  - _需求：1、2、3_

- [x] 2. 实现共享原生扩展构建器
  - 使用 Cython 和目标架构编译器生成 CPython `.so`
  - 集中维护源码保留规则
  - 删除已编译模块对应的源码、字节码和临时编译产物
  - 提供 CI 和 Git hook 可用的只检查模式
  - _需求：1、2、4_

- [x] 3. 替换镜像和开发检查链路
  - 将普通 Dockerfile 和 release Dockerfile 的 PyArmor stage 替换为共享构建器
  - 移除 PyArmor runtime 复制逻辑
  - 移除 1500 行 Git hook 和本地检查限制
  - 更新 CI 路径和检查名称
  - _需求：1、3、4_

- [x] 4. 增加规则与原生产物测试
  - 覆盖全部保留规则和三模块加密范围
  - 验证 `.so` 替换及源码、字节码、C/目标文件清理
  - 验证 Server、license client、tokenizer 导入
  - 验证 LangChain `tools.py` 和旧 MCP 适配器链路
  - _需求：2、5_

- [x] 5. 完成全量验证与交付
  - 运行 Ruff、相关 pytest、全量原生编译和烟雾测试
  - 检查 diff 与正式镜像构建配置
  - 提交分支、推送并创建 PR
  - _需求：1、2、3、4、5_
