package cmd

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

func newSessionUploadCmd() *cobra.Command {
	var target string
	command := &cobra.Command{
		Use:   "upload <session-id> <local-path>",
		Short: "上传本地文件或目录到 session workspace",
		Example: `blade session upload SESSION_ID ./source.txt --to input/source.txt
blade session upload SESSION_ID ./fixtures --to input`,
		Args: cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			api, err := newClient()
			if err != nil {
				return err
			}
			result, err := uploadWorkspacePath(api, args[0], args[1], target)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), result, renderWorkspaceUpload)
		},
	}
	command.Flags().StringVar(&target, "to", "", "workspace 目标路径")
	return command
}

func newSessionUploadSkillCmd() *cobra.Command {
	command := &cobra.Command{
		Use:     "upload-skill <session-id> <skill-directory>",
		Short:   "上传本地 Skill 到已有 session",
		Example: `blade session upload-skill SESSION_ID ./skills/reviewer`,
		Args:    cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			api, err := newClient()
			if err != nil {
				return err
			}
			result, err := uploadLocalSkill(api, args[0], args[1])
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), result, renderSkillUpload)
		},
	}
	return command
}

func newSessionTreeCmd() *cobra.Command {
	var level int
	command := &cobra.Command{
		Use:   "tree <session-id> [workspace-path]",
		Short: "递归显示 session workspace 目录树",
		Example: `blade session tree SESSION_ID
blade session tree SESSION_ID output -L 2
blade session tree SESSION_ID --json --jq '.[] | select(.path == "output/report.pptx")'`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(command *cobra.Command, args []string) error {
			if level < 0 {
				return client.NewInputError("--level must be 0 or a positive integer")
			}
			root := ""
			if len(args) == 2 {
				root = strings.Trim(strings.TrimSpace(args[1]), "/")
			}
			api, err := newClient()
			if err != nil {
				return err
			}
			entries, err := collectSessionTree(api, args[0], root, level)
			if err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), entries, renderSessionTree)
		},
	}
	command.Flags().IntVarP(&level, "level", "L", 4, "最大显示层级，0 表示不限制")
	return command
}

func newSessionCopyDirCmd() *cobra.Command {
	var outputPath string
	command := &cobra.Command{
		Use:   "copy-dir <session-id> <dir-path>",
		Short: "将 workspace 目录下载为 zip",
		Example: `blade session copy-dir SESSION_ID output
blade session copy-dir SESSION_ID output --out ./artifacts.zip`,
		Args: cobra.ExactArgs(2),
		RunE: func(command *cobra.Command, args []string) error {
			api, err := newClient()
			if err != nil {
				return err
			}
			sourceName := filepath.Base(filepath.Clean(args[1])) + ".zip"
			target, err := deduplicateOutputPath(outputPath, sourceName)
			if err != nil {
				return err
			}
			if err := downloadToFile(
				api,
				sessionDirectoryDownloadPath(args[0], args[1]),
				target,
			); err != nil {
				return err
			}
			absolute, err := filepath.Abs(target)
			if err != nil {
				return err
			}
			return format.Render(
				os.Stdout,
				currentFormatOptions(),
				copyFileResp{Path: absolute},
				renderCopyFile,
			)
		},
	}
	command.Flags().StringVar(&outputPath, "out", "", "输出 zip 路径")
	return command
}

func downloadToFile(api *client.Client, remotePath, target string) error {
	directory := filepath.Dir(target)
	if err := os.MkdirAll(directory, 0o755); err != nil {
		return err
	}
	temporary, err := os.CreateTemp(directory, "."+filepath.Base(target)+".*.tmp")
	if err != nil {
		return err
	}
	temporaryPath := temporary.Name()
	defer os.Remove(temporaryPath)

	if err := api.GetToWriter(remotePath, nil, temporary); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Chmod(0o644); err != nil {
		_ = temporary.Close()
		return err
	}
	if err := temporary.Close(); err != nil {
		return err
	}
	return os.Rename(temporaryPath, target)
}

type sessionTreeGetter interface {
	Get(path string, query map[string]string, out any) error
}

func collectSessionTree(
	api sessionTreeGetter,
	sessionID, root string,
	maxLevel int,
) ([]fileEntry, error) {
	entries := make([]fileEntry, 0)
	var walk func(string, int) error
	walk = func(directory string, depth int) error {
		var children []fileEntry
		if err := api.Get(sessionLSPath(sessionID, directory), nil, &children); err != nil {
			return err
		}
		sort.SliceStable(children, func(i, j int) bool {
			if children[i].IsDir != children[j].IsDir {
				return children[i].IsDir
			}
			return strings.ToLower(children[i].Name) < strings.ToLower(children[j].Name)
		})
		for _, entry := range children {
			entries = append(entries, entry)
			if entry.IsDir && (maxLevel == 0 || depth < maxLevel) {
				if err := walk(entry.Path, depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}
	if err := walk(root, 1); err != nil {
		return nil, err
	}
	return entries, nil
}

func renderSessionTree(data any) string {
	entries, ok := data.([]fileEntry)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(entries) == 0 {
		return ".\n"
	}
	entryByParent := make(map[string][]fileEntry)
	for _, entry := range entries {
		parent := workspaceParent(entry.Path)
		entryByParent[parent] = append(entryByParent[parent], entry)
	}
	root := inferTreeRoot(entries)
	var output strings.Builder
	if root == "" {
		output.WriteString(".\n")
	} else {
		output.WriteString(root)
		output.WriteString("\n")
	}
	var render func(string, string)
	render = func(parent, prefix string) {
		children := entryByParent[parent]
		for index, entry := range children {
			last := index == len(children)-1
			connector := "├── "
			nextPrefix := prefix + "│   "
			if last {
				connector = "└── "
				nextPrefix = prefix + "    "
			}
			output.WriteString(prefix)
			output.WriteString(connector)
			output.WriteString(entry.Name)
			if entry.IsDir {
				output.WriteString("/")
			}
			output.WriteString("\n")
			if entry.IsDir {
				render(strings.Trim(entry.Path, "/"), nextPrefix)
			}
		}
	}
	render(root, "")
	return output.String()
}

func inferTreeRoot(entries []fileEntry) string {
	if len(entries) == 0 {
		return ""
	}
	parents := make(map[string]bool)
	paths := make(map[string]bool)
	for _, entry := range entries {
		parents[workspaceParent(entry.Path)] = true
		paths[strings.Trim(entry.Path, "/")] = true
	}
	for parent := range parents {
		if parent != "" && !paths[parent] {
			return parent
		}
	}
	return ""
}

func workspaceParent(workspacePath string) string {
	normalized := strings.Trim(workspacePath, "/")
	index := strings.LastIndex(normalized, "/")
	if index < 0 {
		return ""
	}
	return normalized[:index]
}

func sessionDirectoryDownloadPath(sessionID, directory string) string {
	return "/api/sessions/" + pathEscape(sessionID) + "/download-dir/" +
		escapePathSegments(strings.Trim(directory, "/"))
}
