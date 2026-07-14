# 技术设计

## 架构概览

本次修改覆盖文件工具结果和右侧文件预览两个独立链路：

```mermaid
flowchart LR
    A[Write 解析目标路径] --> B[写入文件]
    B --> C[判断是否在当前工作空间]
    B --> D[判断路径是否包含隐藏名称]
    C --> E[生成“我的文件”提示]
    D --> F[生成隐藏提示]

    G[RightPanel 当前对话 ID] --> H[FilePreviewTab]
    H --> I[WorkspaceFilesPanel]
    I --> J[会话文件接口]
```

## 技术选型

- 后端继续使用现有 `ResolvedWorkspacePath` 的宿主路径和展示路径，不增加新的路径解析入口。
- 比较 `ResolvedWorkspacePath.as_display()` 与 `to_display_cwd()` 得到的沙盒展示路径，判断目标是否位于当前会话工作空间。
- 通过 `PurePosixPath` 检查展示路径的任意组成部分是否以“.”开头。
- 前端将 `FilePreviewTab` 的 `sessionId` 设为必填属性，删除组件内部对全局活跃会话的读取。

## API 与数据设计

不修改 REST、WebSocket 或数据库结构。Write 的 `ToolResult.output` 在原成功信息后追加业务提示，原有 metadata 保持不变。

## 测试策略

- Python 回归测试覆盖工作空间内、工作空间外、隐藏路径，以及两类提示叠加。
- TypeScript 类型检查覆盖 `FilePreviewTab` 必须传入会话 ID 的约束。
- 运行后端相关测试、Ruff、Web lint 和 TypeScript typecheck。

## 安全考虑

- 提示仅使用已经过路径边界校验的沙盒展示路径，不暴露宿主机真实路径。
- 不放宽现有 `/root` 与会话工作空间边界，不改变隐藏文件访问规则。
