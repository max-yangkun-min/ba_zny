package cmd

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
)

const (
	maxTemplateFiles        = 20_000
	maxTemplateExpandedSize = int64(500 * 1024 * 1024)
)

type templateCategory struct {
	ID    string `json:"id,omitempty"`
	Label string `json:"label,omitempty"`
}

type templateMeta struct {
	ID           string           `json:"id"`
	Title        string           `json:"title"`
	Summary      string           `json:"summary,omitempty"`
	Description  string           `json:"description,omitempty"`
	Source       string           `json:"source"`
	Category     templateCategory `json:"category,omitempty"`
	Stack        []string         `json:"stack,omitempty"`
	Fit          []string         `json:"fit,omitempty"`
	Tags         []string         `json:"tags,omitempty"`
	Capabilities []string         `json:"capabilities,omitempty"`
	Included     []string         `json:"included,omitempty"`
}

type hubTemplateMeta struct {
	// BH 的模板 id 是 `<owner>/<slug>` 两段，详情/下载都按它取；slug 只是末段。
	ID           string           `json:"id"`
	Slug         string           `json:"slug"`
	Title        string           `json:"title"`
	Summary      string           `json:"summary"`
	Description  string           `json:"description"`
	Category     templateCategory `json:"category"`
	Included     []string         `json:"included"`
	Capabilities []string         `json:"capabilities"`
	Meta         struct {
		Stack []string `json:"stack"`
		Fit   []string `json:"fit"`
		Tags  []string `json:"tags"`
	} `json:"meta"`
}

type hubTemplateList struct {
	Items []hubTemplateMeta `json:"items"`
	Total int               `json:"total"`
}

type templateListResult struct {
	Items []templateMeta `json:"items"`
	Total int            `json:"total"`
}

type templateMaterializeResult struct {
	ID              string   `json:"id"`
	Source          string   `json:"source"`
	Path            string   `json:"path"`
	Files           int      `json:"files"`
	DirectoryTree   string   `json:"directory_tree"`
	PackageDirs     []string `json:"package_dirs,omitempty"`
	PackageManager  string   `json:"package_manager,omitempty"`
	InstallCommands []string `json:"install_commands,omitempty"`
}

func newTemplateCmd() *cobra.Command {
	c := &cobra.Command{
		Use:   "template",
		Short: "应用模板：发现、查看并落地可运行起点",
	}
	c.AddCommand(newTemplateListCmd())
	c.AddCommand(newTemplateInspectCmd())
	c.AddCommand(newTemplateMaterializeCmd())
	return c
}

func newTemplateListCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "list",
		Short:   "列出模板中心中的应用模板",
		Example: "blade hub template list",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			cli, err := newClient()
			if err != nil {
				return err
			}
			var hub hubTemplateList
			if err := cli.Get("/api/app-dev/templates", map[string]string{"limit": "100"}, &hub); err != nil {
				return err
			}
			result := templateListResult{Items: make([]templateMeta, 0, len(hub.Items))}
			for _, item := range hub.Items {
				result.Items = append(result.Items, fromHubTemplate(item))
			}
			result.Total = len(result.Items)
			return format.Render(os.Stdout, currentFormatOptions(), result, renderTemplateList)
		},
	}
}

func newTemplateInspectCmd() *cobra.Command {
	return &cobra.Command{
		Use:     "inspect <template-id>",
		Short:   "查看模板适用场景、技术栈和包含内容",
		Example: "blade hub template inspect software-factory/react-fastapi",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			cli, err := newClient()
			if err != nil {
				return err
			}
			var hub hubTemplateMeta
			if err := cli.Get("/api/app-dev/templates/"+templatePathEscape(id), nil, &hub); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), fromHubTemplate(hub), renderTemplateDetail)
		},
	}
}

func newTemplateMaterializeCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "materialize <template-id> [target]",
		Short: "把模板安全地复制到目标目录，不覆盖已有文件或执行依赖脚本",
		Long: "把模板落地为可以继续修改的项目文件。target 缺省为当前目录；允许目录中已有平台的 .agent 元数据，" +
			"但只要模板文件与现有文件冲突就会停止，不会静默覆盖。命令会返回两层项目目录树，并检测 package.json 后提示 pnpm 安装命令；不会自动安装依赖。",
		Example: `blade hub template materialize software-factory/react-fastapi .
blade hub template materialize software-factory/agent-native-app ./my-app`,
		Args: cobra.RangeArgs(1, 2),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			target := "."
			if len(args) == 2 {
				target = strings.TrimSpace(args[1])
			}
			if target == "" {
				return client.NewInputError("target 不能为空")
			}

			cli, err := newClient()
			if err != nil {
				return err
			}
			archive, err := cli.GetBinary("/api/app-dev/templates/"+templatePathEscape(id)+"/download", nil)
			if err != nil {
				return err
			}
			count, err := extractTemplateZip(archive, target)
			if err != nil {
				return client.NewInputError("模板落地失败：%v", err)
			}
			abs, err := filepath.Abs(target)
			if err != nil {
				return client.NewInputError("无法解析目标目录：%v", err)
			}
			packageDirs, err := findTemplatePackageDirs(abs)
			if err != nil {
				return client.NewInputError("模板已落地到 %s，但无法检查 package.json：%v", abs, err)
			}
			directoryTree, err := buildDirectoryTree(abs, 2)
			if err != nil {
				return client.NewInputError("模板已落地到 %s，但无法读取项目结构：%v", abs, err)
			}
			result := templateMaterializeResult{
				ID:              id,
				Source:          "hub",
				Path:            abs,
				Files:           count,
				DirectoryTree:   directoryTree,
				PackageDirs:     relativePackageDirs(abs, packageDirs),
				PackageManager:  packageManagerFor(packageDirs),
				InstallCommands: templateInstallCommands(packageDirs),
			}
			return format.Render(os.Stdout, currentFormatOptions(), result, renderTemplateMaterialize)
		},
	}
}

func buildDirectoryTree(root string, maxDepth int) (string, error) {
	var b strings.Builder
	b.WriteString(".\n")

	var writeChildren func(string, string, int) error
	writeChildren = func(dir string, prefix string, depth int) error {
		entries, err := os.ReadDir(dir)
		if err != nil {
			return err
		}
		visible := make([]os.DirEntry, 0, len(entries))
		for _, entry := range entries {
			if !strings.HasPrefix(entry.Name(), ".") {
				visible = append(visible, entry)
			}
		}
		for index, entry := range visible {
			last := index == len(visible)-1
			connector := "├── "
			childPrefix := prefix + "│   "
			if last {
				connector = "└── "
				childPrefix = prefix + "    "
			}
			b.WriteString(prefix)
			b.WriteString(connector)
			b.WriteString(entry.Name())
			if entry.IsDir() {
				b.WriteString("/")
			}
			b.WriteByte('\n')
			if entry.IsDir() && depth < maxDepth {
				if err := writeChildren(filepath.Join(dir, entry.Name()), childPrefix, depth+1); err != nil {
					return err
				}
			}
		}
		return nil
	}

	if maxDepth > 0 {
		if err := writeChildren(root, "", 1); err != nil {
			return "", err
		}
	}
	return strings.TrimSuffix(b.String(), "\n"), nil
}

func findTemplatePackageDirs(root string) ([]string, error) {
	packageDirs := make([]string, 0)
	packageFile := filepath.Join(root, "package.json")
	if info, err := os.Stat(packageFile); err == nil && !info.IsDir() {
		packageDirs = append(packageDirs, root)
	} else if err != nil && !os.IsNotExist(err) {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, err
	}
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		dir := filepath.Join(root, entry.Name())
		info, statErr := os.Stat(filepath.Join(dir, "package.json"))
		if statErr == nil && !info.IsDir() {
			packageDirs = append(packageDirs, dir)
		} else if statErr != nil && !os.IsNotExist(statErr) {
			return nil, statErr
		}
	}
	sort.Strings(packageDirs)
	return packageDirs, nil
}

func packageManagerFor(packageDirs []string) string {
	if len(packageDirs) == 0 {
		return ""
	}
	return "pnpm"
}

func templateInstallCommands(packageDirs []string) []string {
	commands := make([]string, 0, len(packageDirs))
	for _, dir := range packageDirs {
		command := "pnpm install"
		if _, err := os.Stat(filepath.Join(dir, "pnpm-lock.yaml")); err == nil {
			command += " --frozen-lockfile"
		}
		commands = append(commands, "cd "+shellQuote(dir)+" && "+command)
	}
	return commands
}

func relativePackageDirs(root string, packageDirs []string) []string {
	result := make([]string, 0, len(packageDirs))
	for _, dir := range packageDirs {
		relative, err := filepath.Rel(root, dir)
		if err != nil {
			continue
		}
		result = append(result, filepath.ToSlash(relative))
	}
	return result
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}

// hubTemplateID 取两段式 id；老版本 Server 只回 slug 时退回单段。
func hubTemplateID(item hubTemplateMeta) string {
	if id := strings.TrimSpace(item.ID); id != "" {
		return id
	}
	return item.Slug
}

// templatePathEscape 逐段 escape——url.PathEscape 会把 `owner/slug` 的斜杠变成
// %2F，服务端路由认不出来，详情和下载都会 404。
func templatePathEscape(id string) string {
	parts := strings.Split(strings.Trim(path.Clean("/"+id), "/"), "/")
	for i, part := range parts {
		parts[i] = url.PathEscape(part)
	}
	return strings.Join(parts, "/")
}

func fromHubTemplate(item hubTemplateMeta) templateMeta {
	return templateMeta{
		ID:           hubTemplateID(item),
		Title:        item.Title,
		Summary:      item.Summary,
		Description:  item.Description,
		Source:       "hub",
		Category:     item.Category,
		Stack:        item.Meta.Stack,
		Fit:          item.Meta.Fit,
		Tags:         item.Meta.Tags,
		Capabilities: item.Capabilities,
		Included:     item.Included,
	}
}

type zipTemplateFile struct {
	info *zip.File
	rel  string
}

func extractTemplateZip(raw []byte, target string) (int, error) {
	reader, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		return 0, fmt.Errorf("不是有效的 zip 文件：%w", err)
	}
	files := make([]zipTemplateFile, 0, len(reader.File))
	commonRoot := zipCommonRoot(reader.File)
	var expandedSize int64
	for _, item := range reader.File {
		if item.FileInfo().IsDir() {
			continue
		}
		if item.Mode()&os.ModeSymlink != 0 {
			return 0, fmt.Errorf("模板包含不支持的符号链接：%s", item.Name)
		}
		rel, err := safeZipRelativePath(item.Name, commonRoot)
		if err != nil {
			return 0, err
		}
		if rel == "" {
			continue
		}
		expandedSize += int64(item.UncompressedSize64)
		if expandedSize > maxTemplateExpandedSize {
			return 0, fmt.Errorf("模板解压后过大（最多 500 MB）")
		}
		files = append(files, zipTemplateFile{info: item, rel: rel})
	}
	if len(files) > maxTemplateFiles {
		return 0, fmt.Errorf("模板文件过多（最多 %d 个）", maxTemplateFiles)
	}
	root, err := filepath.Abs(target)
	if err != nil {
		return 0, err
	}
	destinations := make([]string, 0, len(files))
	createdDirs := make(map[string]struct{})
	for _, item := range files {
		destination := filepath.Join(root, item.rel)
		if err := rejectSymlinkParents(root, filepath.Dir(destination)); err != nil {
			return 0, err
		}
		if _, err := os.Lstat(destination); err == nil {
			return 0, fmt.Errorf("目标文件已存在：%s", destination)
		} else if !os.IsNotExist(err) {
			return 0, err
		}
		destinations = append(destinations, destination)
		recordMissingTemplateDirs(root, filepath.Dir(destination), createdDirs)
	}
	for index, item := range files {
		destination := destinations[index]
		if err := rejectSymlinkParents(root, filepath.Dir(destination)); err != nil {
			rollbackTemplateExtraction(destinations[:index+1], createdDirs)
			return 0, err
		}
		if err := extractTemplateFile(item.info, destination); err != nil {
			rollbackTemplateExtraction(destinations[:index+1], createdDirs)
			return 0, err
		}
	}
	return len(files), nil
}

func recordMissingTemplateDirs(root, parent string, result map[string]struct{}) {
	for current := parent; templatePathWithin(current, root); current = filepath.Dir(current) {
		if _, err := os.Lstat(current); err == nil {
			return
		} else if !os.IsNotExist(err) {
			return
		}
		result[current] = struct{}{}
		if current == root {
			return
		}
	}
}

func templatePathWithin(path, root string) bool {
	rel, err := filepath.Rel(root, path)
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(os.PathSeparator))
}

func rollbackTemplateExtraction(destinations []string, createdDirs map[string]struct{}) {
	for _, destination := range destinations {
		_ = os.Remove(destination)
	}
	dirs := make([]string, 0, len(createdDirs))
	for dir := range createdDirs {
		dirs = append(dirs, dir)
	}
	sort.Slice(dirs, func(i, j int) bool { return len(dirs[i]) > len(dirs[j]) })
	for _, dir := range dirs {
		_ = os.Remove(dir)
	}
}

func rejectSymlinkParents(root, parent string) error {
	rel, err := filepath.Rel(root, parent)
	if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(os.PathSeparator)) {
		return fmt.Errorf("模板包含不安全路径：%s", parent)
	}
	current := root
	for _, part := range strings.Split(rel, string(os.PathSeparator)) {
		if part == "" || part == "." {
			continue
		}
		current = filepath.Join(current, part)
		info, statErr := os.Lstat(current)
		if os.IsNotExist(statErr) {
			return nil
		}
		if statErr != nil {
			return statErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("目标目录包含符号链接：%s", current)
		}
		if !info.IsDir() {
			return fmt.Errorf("目标路径不是目录：%s", current)
		}
	}
	return nil
}

func zipCommonRoot(items []*zip.File) string {
	root := ""
	found := false
	for _, item := range items {
		name := strings.TrimPrefix(strings.ReplaceAll(item.Name, "\\", "/"), "./")
		if item.FileInfo().IsDir() || name == "" {
			continue
		}
		parts := strings.Split(name, "/")
		if len(parts) < 2 || parts[0] == "" || parts[0] == "." || parts[0] == ".." {
			return ""
		}
		if !found {
			root = parts[0]
			found = true
		} else if parts[0] != root {
			return ""
		}
	}
	if !found {
		return ""
	}
	return root
}

func safeZipRelativePath(name, commonRoot string) (string, error) {
	normalized := strings.ReplaceAll(name, "\\", "/")
	normalized = strings.TrimPrefix(normalized, "./")
	if strings.HasPrefix(normalized, "/") {
		return "", fmt.Errorf("模板包含不安全路径：%s", name)
	}
	parts := strings.Split(normalized, "/")
	if commonRoot != "" && len(parts) > 0 && parts[0] == commonRoot {
		parts = parts[1:]
	}
	clean := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return "", fmt.Errorf("模板包含不安全路径：%s", name)
		}
		clean = append(clean, part)
	}
	return filepath.Join(clean...), nil
}

func extractTemplateFile(item *zip.File, destination string) error {
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	in, err := item.Open()
	if err != nil {
		return err
	}
	defer in.Close()
	mode := item.Mode().Perm()
	if mode == 0 {
		mode = 0o644
	}
	out, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, io.LimitReader(in, maxTemplateExpandedSize+1))
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
}

func renderTemplateList(data any) string {
	result, ok := data.(templateListResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	if len(result.Items) == 0 {
		return "no templates found\n"
	}
	var b strings.Builder
	for _, item := range result.Items {
		fmt.Fprintf(&b, "%s  %s  [%s]\n", item.ID, item.Title, item.Source)
		if item.Summary != "" {
			fmt.Fprintf(&b, "  %s\n", item.Summary)
		}
	}
	return b.String()
}

func renderTemplateDetail(data any) string {
	item, ok := data.(templateMeta)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var b strings.Builder
	format.PrependLabel(&b, "ID", item.ID)
	format.PrependLabel(&b, "Title", item.Title)
	format.PrependLabel(&b, "Source", item.Source)
	format.PrependLabel(&b, "Summary", item.Summary)
	format.PrependLabel(&b, "Description", item.Description)
	format.PrependLabel(&b, "Best for", strings.Join(item.Fit, ", "))
	format.PrependLabel(&b, "Stack", strings.Join(item.Stack, ", "))
	format.PrependLabel(&b, "Capabilities", strings.Join(item.Capabilities, ", "))
	format.PrependLabel(&b, "Included", strings.Join(item.Included, ", "))
	return b.String()
}

func renderTemplateMaterialize(data any) string {
	result, ok := data.(templateMaterializeResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	base := fmt.Sprintf(
		"materialized %s from %s to %s (%d files)\nProject structure (depth 2):\n%s",
		result.ID,
		result.Source,
		result.Path,
		result.Files,
		result.DirectoryTree,
	)
	if len(result.InstallCommands) == 0 {
		return base + "\nNo package.json found.\n"
	}
	return base + "\nDependencies are not installed. Run:\n" + strings.Join(result.InstallCommands, "\n") + "\n"
}
