export type ConnectionProvider = "github" | "feishu" | "wecom"

const CONNECTION_PROMPTS: Record<ConnectionProvider, string> = {
  github: `请帮我连接 GitHub，并在这个会话中直接完成检查和引导。

先运行 gh auth status 检查当前登录状态。如果尚未登录，必须使用 **BgBash** 启动 gh auth login --web（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得该后台任务的 task_id，，先用 lazy_tool_search 搜索 platform:background/logs 获取参数，再用 lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=40 读取输出；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到看到 GitHub 官方设备授权链接和一次性验证码。一旦看到授权信息，立刻在聊天中展示它们，明确告诉我打开链接、输入验证码并完成授权，然后结束本轮回复；不要继续轮询到超时。保持后台任务运行，收到其完成通知后自动执行后续检查，用户回复“已授权”也可作为未收到通知时的兜底。

收到我确认“已授权”后，再检查后台任务状态/日志并运行 gh auth status 确认成功；必要时重新启动一次登录任务，但仍须遵守上述非阻塞规则。成功后执行 gh auth setup-git，并告诉我当前登录的 GitHub 账号。

如果 gh 不可用，请明确说明 GitHub CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
  feishu: `请帮我连接飞书，并在这个会话中直接完成检查和引导。

先运行 lark-cli auth status 检查当前配置和登录状态。如果 CLI 尚未配置，请立即停止并说明：出于安全原因不会在聊天中索取 App Secret；请由部署管理员在该沙盒启动前完成 lark-cli config init 配置，配置完成后回到这里重试。不要继续登录或猜测凭据。若尚未登录，必须使用 **BgBash** 启动 lark-cli auth login --recommend --no-wait --json（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得 task_id，，先用 lazy_tool_search 搜索 platform:background/logs 获取参数，再用 lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=80 读取输出；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到从 JSON 中提取 device_code、授权 URL 或二维码内容。读取到任何授权信息后，必须立刻停止调用工具并在当前回复中展示完整信息、引导我打开或扫码完成授权；不要继续轮询到超时。保持后台任务运行，后续收到完成通知或我回复“已授权”后，再运行 lark-cli auth status 确认成功并告诉我当前已连接状态。

如果 lark-cli 不可用，请明确说明飞书 CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
  wecom: `请帮我连接企业微信，并在这个会话中直接完成检查和引导。

先运行 wecom-cli auth show --status 检查当前授权状态。如果已经是 authorized，运行 wecom-cli auth show 告诉我当前绑定的企业微信机器人即可。如果尚未授权，必须使用 **BgBash** 启动 wecom-cli auth init --noninteractive --no-browser（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得 task_id，，先用 lazy_tool_search 搜索 platform:background/logs 获取参数，再用 lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=80 读取输出（同时检查 stdout 和 stderr）；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到看到企业微信授权提示或授权链接。一旦看到授权信息，优先提取并展示 CLI 返回的完整授权链接，让用户直接打开链接完成授权；不要展示终端 Unicode/ASCII 二维码（网页字体会导致其变形且无法扫描），也不要自行拼接或猜测链接。引导用户打开授权链接完成授权，然后结束本轮回复；不要继续轮询到超时。

首次基础授权完成后，先运行 wecom-cli auth show --status 确认登录，再只检查消息权限是否已获权。如果消息权限缺失且 CLI 返回 authorizationList 链接，立即展示这一个官方授权链接并引导用户打开授权；不要检查文档、通讯录、日程等其他能力，也不要自行拼接或猜测链接。用户回复“已授权”后，只复检消息权限并说明结果。

如果 wecom-cli 不可用，请明确说明企业微信 CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
}

export function getConnectionPrompt(provider: ConnectionProvider): string {
  return CONNECTION_PROMPTS[provider]
}

export function parseConnectionProvider(value: string | null): ConnectionProvider | null {
  return value === "github" || value === "feishu" || value === "wecom" ? value : null
}
