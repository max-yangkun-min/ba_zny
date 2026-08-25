package cmd

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// blade agent run —— 工作流编译产物里 wf.agent() 的传输层。
// prompt 从 stdin 读;POST /api/sessions/{sid}/agents:run,带 BLADE_WORKFLOW_RUN_ID 头,
// 后端以本次工作流的工具调用为锚点派子智能体并等它完成;stdout 只输出子智能体最终文本。

const agentRunTimeout = 60 * time.Minute
const agentPromptMaxBytes = 256 * 1024 // 与服务端 AgentRunRequest.prompt 上限一致

type agentRunResp struct {
	Output string `json:"output"`
}

func newAgentCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "agent",
		Short: "工作流运行时内部命令(由编译产物调用,不供智能体直接使用)",
	}
	c.AddCommand(newAgentRunCmd())
	return c
}

func newAgentRunCmd() *cobra.Command {
	var description, skill string
	var maxTurns int
	c := &cobra.Command{
		Use:   "run",
		Short: "派一个子智能体执行 stdin 里的提示词,等它完成并输出结果",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			runID := strings.TrimSpace(os.Getenv("BLADE_WORKFLOW_RUN_ID"))
			// prompt 出自工作流编译产物(外部内容),读入前就封顶——不给"塞满内存
			// 再被服务端 422"的机会
			raw, err := io.ReadAll(io.LimitReader(os.Stdin, agentPromptMaxBytes+1))
			if err != nil {
				return fmt.Errorf("read prompt: %w", err)
			}
			if len(raw) > agentPromptMaxBytes {
				return fmt.Errorf("prompt 超过 %d 字节上限", agentPromptMaxBytes)
			}
			prompt := strings.TrimSpace(string(raw))
			if err := validateAgentRunInputs(runID, prompt); err != nil {
				return err
			}
			cli, err := newClient()
			if err != nil {
				return err
			}
			body := map[string]any{
				"prompt":      prompt,
				"description": description,
				"max_turns":   maxTurns,
			}
			if skill != "" {
				body["skill"] = skill
			}
			var out agentRunResp
			if err := cli.PostWithTimeoutHeaders(
				"/api/sessions/"+pathEscape(sessionID)+"/agents:run",
				body, &out, agentRunTimeout,
				map[string]string{"X-Blade-Workflow-Run-Id": runID},
			); err != nil {
				return err
			}
			fmt.Fprint(cmd.OutOrStdout(), out.Output)
			return nil
		},
	}
	c.Flags().StringVar(&description, "description", "", "步骤描述(会话里显示)")
	c.Flags().StringVar(&skill, "skill", "", "绑定技能(可选)")
	c.Flags().IntVar(&maxTurns, "max-turns", 60, "子智能体最大轮数")
	return c
}

func validateAgentRunInputs(runID, prompt string) error {
	if runID == "" {
		return fmt.Errorf("BLADE_WORKFLOW_RUN_ID required (only valid inside a workflow run)")
	}
	if prompt == "" {
		return fmt.Errorf("prompt required on stdin")
	}
	return nil
}
