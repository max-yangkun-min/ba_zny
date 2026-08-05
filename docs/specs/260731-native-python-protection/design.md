# 技术设计

## 架构概览

发布构建继续使用现有 `ENCRYPT` 参数，但实现从 PyArmor 字节码混淆切换为 Cython AOT 编译。编译发生在目标架构的 Python builder stage 中，因此 amd64 和 arm64 会分别生成匹配当前 CPython 3.12 ABI 的扩展模块。

```mermaid
flowchart LR
    A[core / host / server 源码] --> B{ENCRYPT}
    B -->|false| C[开发源码镜像]
    B -->|true| D[按保留规则筛选]
    D --> E[Cython 生成临时 C]
    E --> F[目标架构编译器生成 .so]
    F --> G[复制 .so 到原模块位置]
    G --> H[删除对应 .py / .pyc]
    H --> I[运行镜像]
    D --> J[必须保留的源码资源]
    J --> I
```

## 技术栈与选型

- Cython 3.2.9：把普通 Python 模块编译为 CPython 扩展
- setuptools 80.9.0：统一驱动扩展编译
- 系统 C/C++ 工具链：在现有 Debian builder stage 内构建目标架构 `.so`
- `uv tool run`：隔离构建依赖，不把 Cython、setuptools 或 PyArmor runtime 带入运行环境

Cython 指令采用兼容优先配置：

- `language_level=3`
- `annotation_typing=False`，避免依据类型注解改变 Python 语义
- `binding=True`，尽量保留函数签名与反射行为
- `emit_code_comments=False`
- 关闭运行时 docstring，减少源码文本泄露

生成的 C 文件和目标文件只存在于临时目录。成功后仅将 strip 后的 `.so` 放回模块目录，并删除对应 `.py` 和 `.pyc`。

### Pydantic 反射兼容

Cython 的普通方法在运行时属于独立的 native function type，而 Pydantic 默认只把 Python `FunctionType` 视为模型方法。`blade_agent.core._native_compat` 会在各顶层 package 初始化、任何模型类创建之前，通过 Pydantic 官方的 `ignored_types` 配置注册 native function type。源码开发模式下该函数识别到普通 `FunctionType` 后直接返回，不改变开发期行为。

## 源码保留规则

以下文件不编译，原因必须在共享构建脚本中以枚举规则表达：

| 路径 | 保留原因 |
| --- | --- |
| `**/__init__.py` | 保留 Python package 的 `__path__`，使同目录扩展子模块可继续导入 |
| `**/tests/**`、`**/test_*.py` | 测试源码不属于待保护运行时代码 |
| `host/.../execution/langchain_runner.py` | 会按文件路径复制到沙盒并由独立 Python 进程执行 |
| `host/.../skills/legacy_mcp_adapter.py` | 会读取 `__file__` 对应字节并注入 Docker 沙盒 |
| `host/.../solutions/builtin/*/skills/**` | Skill 工具需要 AST 分析、动态导入和 MCP 转换 |
| `host/.../tokenize/data/**` | tokenizer 按固定 `.py` 文件路径动态导入编码实现 |
| `server/.../server/scripts/**` | 开发期代码生成入口需要支持 `python -m` |

除了上述规则，不为普通业务模块增加兜底排除。新增源码依赖入口时必须同时更新共享规则和测试。

## 构建脚本

`scripts/build_native_extensions.py` 是 Docker、CI、Git hook 和测试共用的唯一规则来源。

脚本提供两类行为：

1. 默认转换：就地编译并替换正式构建目录中的符合条件源码
2. `--check`：在临时构建目录完成全量或暂存模块编译，只验证兼容性，不修改工作区

Dockerfile 只负责准备工具链、调用共享脚本以及复制产物，不重复维护排除列表。

## 兼容性测试

测试分为三层：

1. 规则单元测试：覆盖每类保留路径、三模块覆盖范围和调用方配置
2. 全量编译检查：原生构建、源码保护、ABI/依赖或 native runtime 兼容性相关变更触发 CI 编译全部符合条件模块，发现 Cython 或 C 编译错误即失败；普通 Python 业务改动由源码模式测试覆盖，不进入 PR 关键路径
3. 原生产物烟雾测试：在临时源码树执行真实替换，确认模块由 `.so` 加载，并运行 LangChain runner、旧 MCP 适配器、tokenizer、license client、Server 应用创建和健康检查相关测试

正式发版仍在目标架构 runner 和 Docker 构建中全量生成原生扩展，并以该交付产物作为最终门禁；日常 PR 的条件化检查不替代 release 验证。

测试必须显式断言临时产物中不存在符合条件的 `.py`、`.pyc`、生成的 `.c` 或 `.o`，避免“生成了 `.so` 但仍把源码一起交付”的假阳性。

## 多架构策略

不做跨架构编译，也不缓存跨架构 `.so`。现有 Docker workflow 已按 `TARGETARCH` 区分 Python 构建缓存；Cython 在每个目标架构 stage 内调用本地编译器，产物自然匹配该架构和当前 Python ABI。

CI 的常规全量编译验证运行在 amd64。arm64 兼容性由现有多架构 release build 验证，且 Docker 配置测试会防止原生编译被移到 `BUILDPLATFORM` 独立 stage。

## 性能考虑

原生扩展在导入后直接执行编译后的 CPython C API 调用，不引入每次函数调用的解密 VM 或额外 loader。编译配置不主动推断静态类型，目标是保持现有 Python 语义和近似性能；部分解释器调度开销可能下降。关键原则是运行时不增加 PyArmor runtime 包装层。

## 安全考虑

- `.so` 提高静态逆向门槛，但不是不可逆的密码学加密；字符串、常量、符号关系和控制流仍可能被专业逆向分析
- 关闭 C 代码注释和 docstring，strip 非必要符号，且不交付生成的 C、目标文件、对应源码或字节码
- package 初始化文件和动态加载资源仍以源码存在，应保持最小职责，不能放置核心算法或 license 秘密
- 本次不试图用客户端二进制保证 license 不可绕过；license 校验增强需在后续 PR 中单独设计服务端信任边界和篡改响应

## 不在本次范围

- 修改 license 协议、签名或校验逻辑
- 防调试、反注入或完整性自校验
- 支持在不同 Python minor、libc 或 CPU 架构之间复制同一 `.so`
- 将用户 Skill、内置 Skill 工具脚本或代码生成入口强制编译
