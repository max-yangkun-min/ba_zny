export type ConnectionProvider = "feishu" | "wecom"

const CONNECTION_PROMPTS: Record<ConnectionProvider, string> = {
  feishu: "请打开 /connectors 中的飞书连接器，按需开通机器人与本人读取能力。飞书授权由 SuperWork 管理，发送默认使用机器人。",
  wecom: `请帮我连接企业微信，并在这个会话中直接完成检查和引导。

先运行 wecom-cli auth show --status 检查当前授权状态。如果已经是 authorized，运行 wecom-cli auth show 告诉我当前绑定的企业微信机器人即可。如果尚未授权，必须使用 **BgBash** 启动 wecom-cli auth init --noninteractive --no-browser（不要用 Bash 直接运行，也不要等待命令结束）。启动后立即取得 task_id，，先用 lazy_tool_search 搜索 platform:background/logs 获取参数，再用 lazy_tool_run 调用 platform:background/logs，传入 task_id 和 tail=80 读取输出（同时检查 stdout 和 stderr）；如果首次读取为空，允许最多 5 次、每次间隔 1 秒的有上限轮询，直到看到企业微信授权提示或授权链接。一旦看到授权信息，优先提取并展示 CLI 返回的完整授权链接，让用户直接打开链接完成授权；不要展示终端 Unicode/ASCII 二维码（网页字体会导致其变形且无法扫描），也不要自行拼接或猜测链接。引导用户打开授权链接完成授权，然后结束本轮回复；不要继续轮询到超时。

首次基础授权完成后，先运行 wecom-cli auth show --status 确认登录，再只检查消息权限是否已获权。如果消息权限缺失且 CLI 返回 authorizationList 链接，立即展示这一个官方授权链接并引导用户打开授权；不要检查文档、通讯录、日程等其他能力，也不要自行拼接或猜测链接。用户回复“已授权”后，只复检消息权限并说明结果。

如果 wecom-cli 不可用，请明确说明企业微信 CLI 未安装，不要动态安装，也不要改用其他授权机制。`,
}

export function getConnectionPrompt(provider: ConnectionProvider): string {
  return CONNECTION_PROMPTS[provider]
}

export function parseConnectionProvider(value: string | null): ConnectionProvider | null {
  return value === "feishu" || value === "wecom" ? value : null
}
