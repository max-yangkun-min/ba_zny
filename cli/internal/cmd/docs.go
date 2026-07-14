package cmd

import (
	_ "embed"
	"fmt"
	"io"
	"strings"

	"github.com/spf13/cobra"
	"github.com/spf13/pflag"
)

//go:embed skill_header.md
var skillHeader string

const skillFrontmatter = `---
blade_builtin: true
name: blade-cli
description: >
  Blade CLI 用法手册。技能/记忆/会话/大文件/后台任务/部署/浏览器/看板/资源相关操作的唯一入口。
  当任务涉及 skill search/use/run、记住/召回/偏好、历史会话/文件复用、大文件查询、后台任务状态、
  应用发布、浏览器控制、看板管理、或用户资源查询时读取本 skill。
---`

func newDocsCmd(root *cobra.Command) *cobra.Command {
	parent := &cobra.Command{
		Use:    "docs",
		Short:  "文档生成（内部工具）",
		Hidden: true,
	}
	parent.AddCommand(&cobra.Command{
		Use:   "gen-skill",
		Short: "生成 blade-cli SKILL.md 到 stdout",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			return genSkillDoc(cmd.OutOrStdout(), root)
		},
	})
	return parent
}

func genSkillDoc(w io.Writer, root *cobra.Command) error {
	fmt.Fprintln(w, skillFrontmatter)
	fmt.Fprintln(w)
	fmt.Fprintln(w, "# Blade CLI")
	fmt.Fprintln(w)
	fmt.Fprint(w, skillHeader)
	if !strings.HasSuffix(skillHeader, "\n") {
		fmt.Fprintln(w)
	}
	fmt.Fprintln(w)
	fmt.Fprintln(w, "---")
	fmt.Fprintln(w)
	fmt.Fprintln(w, "## 命令参考")

	for _, group := range root.Commands() {
		if group.Hidden || group.Name() == "help" || group.Name() == "completion" {
			continue
		}
		fmt.Fprintln(w)
		writeCmd(w, group, "###")
		for _, sub := range group.Commands() {
			if sub.Hidden || sub.Name() == "help" {
				continue
			}
			fmt.Fprintln(w)
			writeCmd(w, sub, "####")
			for _, subsub := range sub.Commands() {
				if subsub.Hidden || subsub.Name() == "help" {
					continue
				}
				fmt.Fprintln(w)
				writeCmd(w, subsub, "#####")
			}
		}
	}
	return nil
}

func writeCmd(w io.Writer, c *cobra.Command, heading string) {
	fullUse := c.CommandPath()
	parts := strings.SplitN(c.Use, " ", 2)
	if len(parts) > 1 {
		fullUse += " " + parts[1]
	}
	fmt.Fprintf(w, "%s %s\n\n", heading, fullUse)
	fmt.Fprintln(w, c.Short)

	if c.Long != "" {
		fmt.Fprintln(w)
		fmt.Fprintln(w, c.Long)
	}

	localFlags := c.NonInheritedFlags()
	hasVisible := false
	localFlags.VisitAll(func(f *pflag.Flag) {
		if !f.Hidden {
			hasVisible = true
		}
	})
	if hasVisible {
		fmt.Fprintln(w)
		fmt.Fprintln(w, "选项：")
		fmt.Fprintln(w)
		localFlags.VisitAll(func(f *pflag.Flag) {
			if f.Hidden {
				return
			}
			def := ""
			if f.DefValue != "" && f.DefValue != "false" && f.DefValue != "0" {
				def = fmt.Sprintf("（默认 %s）", f.DefValue)
			}
			fmt.Fprintf(w, "    --%s  %s%s\n", f.Name, f.Usage, def)
		})
	}

	if c.Example != "" {
		fmt.Fprintln(w)
		fmt.Fprintln(w, "示例：")
		fmt.Fprintln(w)
		for _, line := range strings.Split(strings.TrimRight(c.Example, "\n"), "\n") {
			fmt.Fprintf(w, "    %s\n", line)
		}
	}
}
