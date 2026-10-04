# R05：协议类型生成采用单向输入

关联：BIG #3240，子任务 #3245。

## 问题与边界

原生成器从上一次 `socket-events.ts` 中抽取手写 override。没有旧输出时，fallback 只保留裸二进制，遗漏 `{ pcm, request_id }`；热生成检查因沿用旧输出而看不到冷启动差异。

本项只改变生成输入与测试接口，不改变 Socket.IO 协议、公开 SDK 出口或 Python schema 导出逻辑，不引入新的 schema 平台。

## 设计

- Python `gen_socket_types.py` 继续输出事件 JSON schema。
- 二进制 ASR override 唯一定义在 `scripts/socket-type-overrides.mjs`，由 JS 生成器导入。生成产物整体禁止手写，不再保留 regex 抽取或 fallback。
- `generateSocketTypes(schemas, outputPath)` 从明确输入生成并写入目标；目标文件只写不读。CLI 仍默认生成 `src/types/socket-events.ts`，可传第一个位置参数覆盖输出路径，便于临时目录验证。
- 导入生成函数不运行 Python 子进程；默认 CLI 继续执行原有 `uv run --no-sync` schema 导出命令。

保留 `ArrayBuffer`、`Uint8Array` 与 `{ pcm: ArrayBuffer | Uint8Array; request_id?: string }`。后端 `asr_audio` 对裸 bytes/bytearray 与包含 pcm/request_id 的 dict 均有真实消费分支；事件注册表对二进制事件使用 null schema，不能由 JSON schema 直接表达这段类型。

## 消费与验证

消费链：Python 事件 schema → JS 生成器 → `socket-events.ts` → Socket.IO 事件接口与 SDK internal 类型出口；公共 API 报告及 typecheck 继续沿用原命令。

新增 `tests/gen-types.test.mjs`，纳入现有 Vitest 默认测试集合，无需修改依赖或脚本：

1. 无旧产物且父目录不存在时能生成。
2. 旧产物包含错误手写 override 时，热生成与冷生成逐字节一致。
3. 连续两次生成逐字节一致。
4. TypeScript compiler API 检查冷生成接口接受三类 ASR 形态，包括对象两类 pcm 与可选 request_id；非二进制 pcm、数字 request_id、裸字符串拒绝。

另以真实 Python schema 跑 CLI 临时冷/热/重复生成，比较字节；跑 agent-client unit/typecheck、`gen:types:check` 及根 `api:check`。不涉及运行期 Python 逻辑或 event loop，无新增热路径 IO。

## 本次结果

- 真实 schema 的冷、错误旧 override 热、重复生成及已提交产物一致，SHA256：`f825af5664ecf7f4b2d0d50091cee9f008457f8d0c7133f3fcbb3fd0b8792e17`。
- agent-client：35 个测试文件通过，635 项测试通过，2 项既有测试跳过；4 项新增生成器回归均通过。
- agent-client typecheck、gen:types:check、根 api:check（三个 SDK）通过；package.json 与 lockfile 未改动。
- 使用工作区内独立 node_modules 与共享 pnpm store；Python 使用云环境已有 Pydantic、工作区虚拟环境与明确 PYTHONPATH，未执行完整后端依赖同步。
