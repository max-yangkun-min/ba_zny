package cmd

import (
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)


const agentRunTimeout = 60 * time.Minute
const agentPromptMaxBytes = 256 * 1024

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
