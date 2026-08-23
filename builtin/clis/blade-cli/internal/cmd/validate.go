package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

type authoringValidateRequest struct {
	Path string `json:"path"`
}

type authoringValidateResp struct {
	Valid        bool   `json:"valid"`
	ArtifactType string `json:"artifact_type"`
	Name         string `json:"name"`
	Path         string `json:"path"`
	RoleCount    int    `json:"role_count,omitempty"`
	SkillCount   int    `json:"skill_count,omitempty"`
}

func newSkillCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "skill",
		Short: "编写和校验 Skill",
		RunE:  rejectUnknownAuthoringCommand,
	}
	command.AddCommand(newAuthoringValidateCmd("skill", "skill_data"))
	return command
}

func newSolutionCmd() *cobra.Command {
	command := &cobra.Command{
		Use:   "solution",
		Short: "编写和校验 Solution",
		RunE:  rejectUnknownAuthoringCommand,
	}
	command.AddCommand(newAuthoringValidateCmd("solution", "solution_name"))
	return command
}

func rejectUnknownAuthoringCommand(cmd *cobra.Command, args []string) error {
	if len(args) > 0 {
		return fmt.Errorf("unknown command %q for %q", args[0], cmd.CommandPath())
	}
	return cmd.Help()
}

func newAuthoringValidateCmd(artifactType, defaultPath string) *cobra.Command {
	label := strings.ToUpper(artifactType[:1]) + artifactType[1:]
	return &cobra.Command{
		Use:     "validate [path]",
		Short:   "让 Blade Agent Server 校验 " + label,
		Example: "blade " + artifactType + " validate " + defaultPath,
		Args:    cobra.MaximumNArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			path := defaultPath
			if len(args) == 1 {
				path = strings.TrimSpace(args[0])
			}
			if path == "" {
				return client.NewInputError("path 不能为空")
			}
			sessionID, err := currentSessionID()
			if err != nil {
				return err
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			var response authoringValidateResp
			if err := api.Post(
				"/api/sessions/"+pathEscape(sessionID)+"/"+artifactType+"-validate",
				authoringValidateRequest{Path: path},
				&response,
			); err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				response,
				renderAuthoringValidation,
			)
		},
	}
}

func renderAuthoringValidation(data any) string {
	response, ok := data.(authoringValidateResp)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if !response.Valid {
		return "校验未通过\n"
	}
	label := "Skill"
	if response.ArtifactType == "solution" {
		label = "Solution"
	}
	return fmt.Sprintf("校验通过：%s %s（%s）\n", label, response.Name, response.Path)
}
