# 表单控件操作参考

从 [user-browser 入口](../SKILL.md) 按需读取。入口中的权限、目标页面隔离与坐标守卫仍然适用。

## 选择控件怎么操作

- 原生下拉框、组合框、带明确选项的选择控件优先用 `select`，不要用连续 `ArrowDown` 猜位置。
- 常用方式：

```bash
blade browser select --ref ref_12 --option "每天"
blade browser select --ref ref_12 --value daily
blade browser select --ref ref_12 --index 0
blade browser wait 1
blade browser read
```

- `--option` 按页面可见文字选择；`--value` 按 option value 精确选择；`--index` 是最后兜底。
- `select` 失败并提示 `option_not_found` 时，先重新 `read` 查看当前可用选项，再改用更完整的选项文本、`--value` 或 `--index`。
- 目标不是选择控件并提示 `not_selectable` 时，重新 `read`，选择真正的 combobox/select/listbox ref。

## 输入框怎么填写

- 文本输入、textarea、富文本编辑器和聊天输入框优先用 `fill`，不要优先用 `type --clear`。
- `fill` 默认清空目标后填写完整文本；需要保留原内容时才加 `--append`。

```bash
blade browser fill --ref ref_8 --text "张三"
blade browser clear --ref ref_8
blade browser fill --ref frame_18:ref_3 --text "补充说明" --append
blade browser wait 1
blade browser read
```

- `fill` 成功会返回目标当前文本摘要；如果页面没有接收文本，重新 `read` 确认 ref 是否指向真正的输入控件。
- 需要清空字段或触发“必填”校验时，用 `clear --ref`，不要省略 `fill --text` 或凭空判断字段已清空。
- `fill` 失败并提示 `not_fillable` 或 `not_text_input` 时，重新读取页面，选择 input、textarea、contenteditable 或编辑器区域的 ref。
- `type` 保留为低层兜底：需要向当前已聚焦元素模拟连续输入、快捷键前输入，或 `fill` 无法覆盖的特殊控件时再用。

## 单选、复选和卡片选项怎么选择

- radio、checkbox、网页内可见选项、卡片式选项、`role="option"` 等优先用 `choose`，不要直接猜测坐标点击。
- Tree/TreeSelect 场景优先查看 `tree_summary`：它会给出节点 label、path、expanded、checked、checkbox_ref 和可能的 expand_ref。选择“华东销售组/数据组”等目标时，优先使用对应节点或 checkbox_ref；如果目标节点没有出现在当前 read 中，不要按顺序猜测或点相邻节点。
- Tree 目标未出现时，先找同一树里 collapsed 的父级或业务上可能包含目标的分组（例如“研发中心”下常见“平台组/数据组”），用 expand_ref 或父级 ref 展开，再 fresh read；目标仍不存在才说明该组件语义不足或数据未渲染。
- 已经从 `read` 看到具体选项 ref 时，直接选择该 ref：

```bash
blade browser choose --ref ref_20
blade browser wait 1
blade browser read
```

- 只知道选项文本时，在当前可见页面中按文本选择；如果想限制范围，可以同时提供容器 ref：

```bash
blade browser choose --option "现代设计风"
blade browser choose --ref ref_18 --option "上海"
```

- `choose` 失败并提示 `ambiguous_option` 时，使用更完整的选项文本，或先 `read` 后改用具体选项 ref。
- `choose` 失败并提示 `option_not_found` 时，先确认选项是否已经展开或在当前局部区域可见；必要时先点击/滚动/读取再选择。

## 穿梭框怎么操作

- Transfer/穿梭框优先查看 `transfer_summary`，不要从普通 DOM 猜。
- `panel 1`、`panel 2` 只表示当前摘要里的面板顺序；根据用户目标判断哪个是源面板、哪个是目标面板，不要假设永远从左到右。
- 操作流程固定为：在源面板中选择目标条目 -> 点击指向目标面板的方向按钮 -> fresh `read` 验证目标面板包含这些条目。
- `checked="true"` 只表示该条目在当前面板里被选中，通常只是“待移动”状态；它不等于已经移动完成。
- `buttons` 里的 `direction="to_next_panel"` / `direction="to_previous_panel"` 表示移动方向。目标面板在当前面板之后时用 `to_next_panel`，目标面板在当前面板之前时用 `to_previous_panel`。
- 如果方向按钮 disabled，说明当前没有可移动的已选条目、选错了面板，或目标条目已经在目标面板；先 fresh `read` 确认面板和 checked 状态，不要连续点击条目并宣布完成。

## 级联、滑块和上传怎么操作

- Cascader/级联选择器优先依据 `overlay_summary`、`cascader_summary`、`visible_option_summary` 和可见路径逐级选择，不要用坐标或选项顺序猜。`visible_option_summary` 是兼容提示；如果同时存在 `overlay_summary`，优先使用 `overlay_summary` 中的 option ref。
- 选择“华南 / 深圳 / 南山”这类路径时，每点一级都 `read` 一次，确认下一列出现目标选项。若组件库没有稳定暴露可见选项，说明该子任务不可稳定完成并继续后续任务。
- Slider 出现频率较低，不使用专用命令。硬规则：优先 `click --ref <slider-ref>` 聚焦滑块，再用键盘调整，不要优先拖动。
- 推荐流程：`read` 获取 `slider_summary` 当前值和 ref -> `click --ref <slider-ref>` 聚焦 -> 先用 `key PageUp/PageDown` 做大步调整，接近目标后再用 `key ArrowRight/ArrowLeft` 微调 -> 每次或每组按键后 `read` 验证 `slider_summary` 或业务标签里的数值。
- 不要用大量连续 `ArrowRight/ArrowLeft` 做长距离调整；这些方向键通常只移动 1 个 step。需要从 60 到 80 这类跨度时，优先 PageUp/PageDown 或 Home/End 后微调。
- Slider 禁止一开始使用 `click --x --y` 或拖拽坐标。只有 ref 聚焦 + 键盘调整失败、read 无法提供 slider ref、且已说明风险时，坐标才是最后降级。
- Slider 未达到目标值时，不要说“接近完成”。例如目标 80%，读到 78% 就仍未完成；可再用键盘微调或说明无法精确达到。
- 文件上传不要尝试操作系统原生文件选择框，也不要用 `fill` 填文件路径。找到 `upload_summary` 中 `type=file_input` 的 ref 后使用：

```bash
blade browser upload --ref ref_42 --path "/path/to/file.pdf"
blade browser wait 1
blade browser read
```

- 如果 `click` 上传按钮后打开原生文件框、页面卡住或返回能力边界，说明 user-browser 不能操作 OS 文件框；改用 `upload`，或让用户人工选择文件。
- 用户要求上传本地文件时，必须保留用户提供的宿主机路径原文，先 `read --filter all` 找 `upload_summary type=file_input`，然后直接 `upload --ref ... --path "<用户提供的路径>"`；不要先点击上传按钮，不要把宿主机路径改写成 agent 工作区路径。
- 如果只有 `upload_summary type=upload_trigger` 或可见按钮“选择附件/上传附件”，不要点击它；这通常会打开 OS 文件框。应说明当前页面未暴露可自动设置的 file input，或要求更新/重载扩展后重新 read。

