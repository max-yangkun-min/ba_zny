# #3062 设置与管理页面：短设计

跟踪：#3062（父项 #3057）。需求与验收表以 issue 正文为准，这里只记落点与取舍。

## 1. 范围

`components/settings/`、`components/admin/`、`components/profile/`、`pages/Admin*.tsx`（管理页及其总览、趋势子页）、`components/studio/llm-observation/LLMObservationPage.tsx`（路由 `/settings/llm-obs`，归属表里写作 `pages/LLMObservationPage.tsx`）。

## 2. 组件替换：外观不变，交互交给 `@blade-hq/ui`

截图基线容差是每张图 50 个像素，CLI 生成的 shadcn 组件自带外观（按钮的 1px 透明边框、`text-sm`、图标强制 16px，页签的底色与阴影，开关的尺寸与滑块色）直接套上去一定超出。按 #3059 的约定，外观差异在 `packages/ui/src/composites/` 补齐：

| 组件 | 落点 | 做法 |
| --- | --- | --- |
| Button | `composites/button.tsx` | 包 CLI 生成的 Button：保留它的焦点环与 `asChild`，把它的默认尺寸、边框、字号、圆角、图标尺寸等外观归零，外观完全由调用方 `className` 给出。调用点 `<button>` 原样改名，类名不动 |
| Tabs | `composites/tabs.tsx` | 基于 Radix Tabs 原语，不带默认外观（本领域有侧栏导航、下划线、分段三种页签外观）；键盘方向键、`role=tab`、`aria-selected` 由 Radix 提供 |
| ToggleGroup | `composites/toggle-group.tsx` | 基于 Radix ToggleGroup 原语，用于「几个值里选一个」的分段选择（显示模式、打开方式、时间范围），外观由调用方给 |
| Switch | `composites/switch.tsx` | 基于 Radix Switch 原语，根节点与滑块的外观都由调用方给（现有两种开关尺寸不同） |
| Select | `components/select` + `composites/select` | 触发器用调用方原有的尺寸类覆盖；Radix Select 不接受空字符串选项，本领域在 `components/settings/SettingsSelect.tsx` 统一做空值映射 |
| AlertDialog / Dialog / Sheet / Popover / sonner | 现有 composites | 原生 `confirm` / `prompt`、手写抽屉、手写下拉、手写遮罩、底部浮条改用它们 |

原生 `<select>` 换成 Radix Select 是本 PR 唯一预期的静态视觉变化（下拉箭头由系统绘制改为图标），出现在截图里的位置在 PR 中附前后对比。原生复选框、单选框和 `<details>` 不是手写交互组件，保持原样。

## 3. 颜色

codemod 把 `前缀-[hsl(var(--x))]` 改成语义类：`--x` 已在 `theme.css` 注册的直接换；带透明度的 `[hsl(var(--x)/0.35)]` 换成 `x/35`。本领域用到的 `--swf-*` 语义色补进 `theme.css` 的 `@theme inline`。

`bg-[hsl(var(--x))/0.1]` 这种把透明度写在括号外的写法，Tailwind 生成的是非法声明，计算时回到 `unset`（背景透明、文字色继承、边框取 currentColor），原意从未生效。为保持外观：背景与文字类直接删；边框类改成等价的 `border-current`（全站有 `* { border-color: hsl(var(--border)) }`，直接删会变灰）。原意的淡色效果由 #3089 交设计确认。

原生色板（`slate-*`）改语义 token。终端命令块的 `#18181b` 是有意写死的终端配色（深浅主题一致），保留。`app.css` 里的主题补丁都是全局类，只有本领域独占的才删。

## 4. 请求

- queryKey：本领域的 key 全部迁到 `lib/query-keys.ts` 的 `settings` / `admin` 分组，形状不变；`account-computers` 与聊天侧 `ComputerPickerPanel` 共用工厂里的同一个 key，`daemon-list` 与 `SessionTitleBar` 共用。
- 设置弹窗每次打开逐个读 5 个偏好：其中 4 个在启动偏好批量缓存里，改从 `startupPreferencesQueryOptions` 取（缓存新鲜时不发请求），`memory.enabled` 单独一个查询。保存后两边缓存都更新。仍保留「读到或改过才写回」的保护。
- 轮询：模型配置 3s、设备列表 5s、探测进度 500ms、运营分析 2s/5s、总览与 LLM 观测 60s——后端都没有对应的 socket 推送，本 PR 不去掉，记到子项 9（#3066）评估推送。
- `ModelConfigPanel` 的 3s 轮询与 `RuntimePanel` 的 5s 轮询都只在面板挂载期间运行（设置弹窗「设备与连接」页签、管理页「模型与服务」），不影响 S1–S3。

## 5. 拆文件

超过 800 行的文件按职责拆成同目录子文件（不改行为）：`SettingsDialog`（外壳 / 偏好页 / 云电脑维护与确认框 / 关于页）、`ModelConfigPanel`（纯函数 / 目录栏 / 编辑区 / 检查器 / Provider 抽屉 / 表单件）、`RuntimePanel`（当前电脑卡片 / 电脑卡片 / 安装说明 / 资源限制）、`ModelProbeReport`（进度弹窗 / 报告明细）。

## 6. 不做

- 模型配置、运行时管理的功能调整；后端接口。
- `ModelConfigPanel` 目录栏与检查器的拖拽宽度：它们是随断点改变列数的 CSS Grid，`Resizable` 表达不了断点重排；也不依赖 `react-resizable-panels` v2，保留。

## 7. 验收

typecheck / lint / vitest、`dist:check`、e2e-sdk、插件构建；box 上截图基线（设置各页签 × 浅 / 深 / 窄屏）与请求基线 S1–S3。grep 证据见 PR。
