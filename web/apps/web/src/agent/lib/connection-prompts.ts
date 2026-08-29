export type ConnectionProvider = "github" | "feishu"

const CONNECTION_PROMPTS: Record<ConnectionProvider, string> = {
  github: `请帮我连接 GitHub，并在这个会话中直接完成检查和引导。

先运行 gh auth status 检查当前登录状态。如果尚未登录，必须使用 **BgBash** 启动 gh auth login --web（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得该后台任务的 task_id，并用 blade bg logs <task_id> --tail 40 --json 读取输出；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到看到 GitHub 官方设备授权链接和一次性验证码。一旦看到授权信息，立刻在聊天中展示它们，明确告诉我打开链接、输入验证码并完成授权，然后结束本轮回复；不要继续轮询到超时。保持后台任务运行，收到其完成通知后自动执行后续检查，用户回复“已授权”也可作为未收到通知时的兜底。

收到我确认“已授权”后，再检查后台任务状态/日志并运行 gh auth status 确认成功；必要时重新启动一次登录任务，但仍须遵守上述非阻塞规则。成功后执行 gh auth setup-git，并告诉我当前登录的 GitHub 账号。

如果 gh 不可用，请明确说明 GitHub CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
  feishu: `请帮我连接飞书，并在这个会话中直接完成检查和引导。

先运行 lark-cli auth status 检查当前配置和登录状态。如果 CLI 尚未配置，请立即停止并说明：出于安全原因不会在聊天中索取 App Secret；请由部署管理员在该沙盒启动前完成 lark-cli config init 配置，配置完成后回到这里重试。不要继续登录或猜测凭据。若尚未登录，必须使用 **BgBash** 启动 lark-cli auth login --recommend --no-wait --json（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得 task_id，并用 blade bg logs <task_id> --tail 80 --json 读取输出；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到从 JSON 中提取 device_code、授权 URL 或二维码内容。读取到任何授权信息后，必须立刻停止调用工具并在当前回复中展示完整信息、引导我打开或扫码完成授权；不要继续轮询到超时。保持后台任务运行，后续收到完成通知或我回复“已授权”后，再运行 lark-cli auth status 确认成功并告诉我当前已连接状态。

如果 lark-cli 不可用，请明确说明飞书 CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
}

export function getConnectionPrompt(provider: ConnectionProvider): string {
  return CONNECTION_PROMPTS[provider]
}

export function parseConnectionProvider(value: string | null): ConnectionProvider | null {
  return value === "github" || value === "feishu" ? value : null
}
