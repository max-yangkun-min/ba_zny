# 用户自定义模型的图片能力判定

## 问题

平台反馈：会话里上传的图片已存进工作区，`Read` 却返回「当前模型不支持图片输入」，同一模型在用户自己的环境可以正常读图；切换模型后提示完全相同。用户已在「我的模型」里勾选「支持图片输入」。

图片能力在四个位置各自判定，输入不同，结论会分叉：

| 位置 | 依据 |
|---|---|
| `host/llm/client.py:_profile_supports_image_input_fast` | profile 配置 → 模型名猜测（`deepseek-v4*`）→ 运行期拒图标记 |
| `host/orchestrator/multimodal_policy.py` | profile 配置 → 运行期标记 → 已解析能力 / 远程目录 / fallback |
| `server/model_catalog.py` + `routes/config.py` | 目录 input modalities，再叠加用户 override |
| `server/personal_models.py:configured_profile` | 用户 override，缺省时回退 provider service baseline |

由此产生三类真实故障：

1. **已解析的视觉能力被模型名猜测覆盖。** 用户勾选或目录已声明支持图片，`_profile_supports_image_input_fast` 仍会对 `deepseek-v4*` 强制返回 false；`build_multimodal_policy` 不做同一判定，输入框按支持图片处理，`Read` 却拒绝。用户只看到「模型不支持图片」，没有任何可改的配置项。
2. **平台全局视觉开关套到用户自己的服务上。** 用户 provider 只持久化连接字段，其余字段由 `EngineConfig()` 的进程环境补齐。部署里的 `SUPPORTS_VISION=false` / `TOOL_RESULT_IMAGE_MODE=disabled` 描述的是平台默认服务，却让所有个人模型变纯文本。
3. **一次拒图标记永久生效。** Python 与 Go 的文本-only 标记按 endpoint+model 存到进程级，只有管理员配置重载或重启才清除。用户修改自己的模型配置后标记仍在，修正后的模型继续被拒。

## 决定

- **能力以已解析结论为准。** `model_capabilities_resolved=True`（目录、管理员配置或用户设置）时不再应用模型名猜测；猜测只用于完全没有能力信息的情况。判错的代价是请求被上游拒绝一次，随后由运行期标记纠正，这是可恢复的。
- **两个判定点使用同一顺序。** `multimodal_policy` 补上未解析场景的模型名判定，避免输入框与 `Read` 再次分叉。
- **用户服务不继承平台默认服务的图片策略。** 用户 provider 解码基线限定 `supports_vision=True`、`tool_result_image_mode=user_message`；平台模型的判定不变。用户显式关闭图片（override `supports_vision=false`）仍然生效。
- **用户提交的能力值是显式答案，即使与目录一致也保存。** 用户 provider 的目录快照不可靠（当前不会主动刷新），省略会退化成服务基线；显式 `true/false` 必须原样进入 override。
- **标记清理广播到全部 Python worker。** 多 worker 下 epoch 是进程内的，只清处理保存的 worker 会让其他 worker 继续返回旧 epoch、Go 侧旧结论继续生效。复用平台配置扇出机制新增 `vision` 类别，只携带受影响的 endpoint+model 对，接收方仅清除对应标记；单 worker 部署不发送。
- **只在图片策略或连接变化时清除拒图标记。** 标记描述的是旧配置下的观察结果：模型能力设置变化、provider 地址/鉴权头/密钥变化时清除并轮换 epoch；只改显示名或同步 provider 时保留有效标记，避免反复重试已被拒绝的图片。Go 侧通过新的 epoch 自然失效。
- 管理员保存路径继续整体 `clear_model_capability_overrides()`，不变。

## 影响面

- `_runner_provider` 产出的 `supports_vision`（Go `Read` 工具的图片注入、消息归一化、压缩计数）。
- 前端模型目录 `supportsImage` / 输入框图片处理（与 runner 现在一致）。
- 个人模型的 `configured_profile`（`supports_vision` 与 `tool_result_image_mode`）。
- 不做兼容迁移：历史用户配置在下次保存模型时获得新的能力判定与标记清理；没有显式 override 的模型按用户服务基线（支持图片）处理。

## 验证

- `tests/test_runner_vision_overrides.py`：已解析 `deepseek-v4*` 保留图片能力；未解析仍拒绝；已解析纯文本仍拒绝。
- `tests/test_multimodal_policy.py`：未解析 `deepseek-v4*` 返回 `known-text-only`；已解析返回 `profile`。
- `tests/test_personal_models.py`：`SUPPORTS_VISION=false` 环境下个人模型仍按配置支持图片；显式 `supports_vision=false` 仍然关闭。
- `tests/test_user_model_config.py`：用户保存模型后旧文本-only 标记被清除。
