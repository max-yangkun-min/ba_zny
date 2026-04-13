# 需求文档

## 简介

本次变更包含三件事：

1. **去掉 `Artifact` 工具**：经调查发现 `Artifact` 工具与 `Write` 工具功能重叠——`Write` 工具自身已经会发出 `artifact:created` 事件并触发前端 preview 自动打开，`Artifact` 工具属于冗余入口，混淆 LLM 选择。
2. **保证 Write 工具自动打开 preview**：当前链路（`pushArtifact()` 设置 `rightPanelCollapsed=false, activeRightTab='preview'`）已经实现。本次只需确保删除 `Artifact` 工具后该行为仍然生效。
3. **优化 CSV 预览可视化**：当前 CSV 文件被识别为 `text/csv` 后，前端 `resolveArtifactType` 没有对应分支，落入 default 走 `FilePreview`，呈现为纯文本。需要让 CSV 以表格形式展示。

## 关键决策

- **D-01**：彻底删除 `Artifact` 工具的工具定义、Provider 处理分支、相关测试与 display 映射。保留事件名 `artifact:created`（Write 在用，无歧义负担）。
- **D-02**：Write 触发 preview 自动打开的链路保持不动。删除 Artifact 后端到端验证 Write 仍能自动打开 preview。
- **D-03**：CSV 走独立 PreviewTarget 类型 `csv`，新增独立 `CsvPreview` 组件。不复用 `ExcelPreview`：`ExcelPreview` 接收 `src: URL`（XLSX.read ArrayBuffer），而 CSV 是文本 content 直接传输；硬塞会增加无意义的 blob URL 转换。
- **D-04**：CSV 组件本期只做"基础表格化"——表头加粗 + 斑马纹 + 横向/纵向滚动 + 自适应列宽。虚拟滚动、筛选/排序、列宽拖拽留作未来增量。CSV 解析使用 `papaparse`（成熟、轻量、对中文/转义/换行处理稳定）。

## 需求

### 需求 1 - 移除 Artifact 工具

**用户故事：** 作为产品架构师，我希望工具列表中没有冗余入口，以便 LLM 在产生预览时只有 `Write` 一条清晰路径。

#### 验收标准

1. 当 LLM 列出所有可用工具时，工具清单中不应包含 `Artifact`
2. 当 LLM 调用 `Write` 工具写入文件后，前端右侧 preview 面板应自动打开并显示该文件
3. 当后端单元测试运行时，与 `Artifact` 工具相关的用例应被一并移除而不影响其他用例
4. 当前端构建时，`display-utils.ts` 中关于 `Artifact` 的映射应被移除

### 需求 2 - CSV 预览表格化

**用户故事：** 作为业务用户（财务/产品经理等），我希望写出的 CSV 文件在右侧预览中以表格呈现，以便快速核对数据。

#### 验收标准

1. 当 `Write` 工具写入扩展名为 `.csv` 的文件时，前端 preview 应识别为 CSV 类型并使用表格组件渲染
2. 当 CSV 内容包含表头时，第一行应作为表头展示并视觉上区别于数据行
3. 当数据行较多时，预览区域应支持横向与纵向滚动，表格不应撑破容器
4. 当 CSV 包含被引号包裹的字段、字段内含逗号或换行时，解析应正确不串行
5. 当 CSV 文件解析失败时，应回退到纯文本展示并提示错误，而非白屏
