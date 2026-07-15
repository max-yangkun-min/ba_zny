package cmd

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/so2liu/blade-agent/cli/internal/client"
	"github.com/so2liu/blade-agent/cli/internal/format"
	"github.com/spf13/cobra"
	"gopkg.in/yaml.v3"
)

const (
	localTemplatesRelativePath = ".agent/solution/_templates"
	localTemplateManifest      = ".blade-template.yaml"
	maxTemplateFiles           = 20_000
	maxTemplateExpandedSize    = int64(500 * 1024 * 1024)
)

type templateCategory struct {
	ID    string `json:"id,omitempty"`
	Label string `json:"label,omitempty"`
}

type templateMeta struct {
	ID           string           `json:"id" yaml:"id"`
	Title        string           `json:"title" yaml:"title"`
	Summary      string           `json:"summary,omitempty" yaml:"summary"`
	Description  string           `json:"description,omitempty" yaml:"description"`
	Source       string           `json:"source" yaml:"-"`
	Category     templateCategory `json:"category,omitempty" yaml:"-"`
	Stack        []string         `json:"stack,omitempty" yaml:"stack"`
	Fit          []string         `json:"fit,omitempty" yaml:"fit"`
	Tags         []string         `json:"tags,omitempty" yaml:"tags"`
	Capabilities []string         `json:"capabilities,omitempty" yaml:"capabilities"`
	Included     []string         `json:"included,omitempty" yaml:"included"`
	LocalPath    string           `json:"local_path,omitempty" yaml:"-"`
}

type hubTemplateMeta struct {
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
	Items    []templateMeta `json:"items"`
	Total    int            `json:"total"`
	Warnings []string       `json:"warnings,omitempty"`
}

type templateMaterializeResult struct {
	ID     string `json:"id"`
	Source string `json:"source"`
	Path   string `json:"path"`
	Files  int    `json:"files"`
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
		Short:   "列出当前 Solution 内置模板和模板中心模板",
		Example: "blade template list",
		Args:    cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			result := templateListResult{}
			locals, err := loadLocalTemplates()
			if err != nil {
				result.Warnings = append(result.Warnings, err.Error())
			} else {
				result.Items = append(result.Items, locals...)
			}

			cli, clientErr := newClient()
			if clientErr != nil {
				if len(result.Items) == 0 {
					return clientErr
				}
				result.Warnings = append(result.Warnings, "模板中心未连接："+clientErr.Error())
			} else {
				var hub hubTemplateList
				if err := cli.Get("/api/app-dev/templates", map[string]string{"limit": "100"}, &hub); err != nil {
					if len(result.Items) == 0 {
						return err
					}
					result.Warnings = append(result.Warnings, "模板中心暂时不可用："+err.Error())
				} else {
					seen := make(map[string]struct{}, len(result.Items))
					for _, item := range result.Items {
						seen[item.ID] = struct{}{}
					}
					for _, item := range hub.Items {
						hubItem := fromHubTemplate(item)
						if _, exists := seen[hubItem.ID]; exists {
							continue
						}
						seen[hubItem.ID] = struct{}{}
						result.Items = append(result.Items, hubItem)
					}
				}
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
		Example: "blade template inspect react-fastapi",
		Args:    cobra.ExactArgs(1),
		RunE: func(cmd *cobra.Command, args []string) error {
			id := strings.TrimSpace(args[0])
			if local, ok, err := findLocalTemplate(id); err != nil {
				return err
			} else if ok {
				return format.Render(os.Stdout, currentFormatOptions(), local, renderTemplateDetail)
			}

			cli, err := newClient()
			if err != nil {
				return err
			}
			var hub hubTemplateMeta
			if err := cli.Get("/api/app-dev/templates/"+pathEscape(id), nil, &hub); err != nil {
				return err
			}
			return format.Render(os.Stdout, currentFormatOptions(), fromHubTemplate(hub), renderTemplateDetail)
		},
	}
}

func newTemplateMaterializeCmd() *cobra.Command {
	return &cobra.Command{
		Use:   "materialize <template-id> [target]",
		Short: "把模板安全地复制到目标目录，不覆盖已有文件",
		Long: "把模板落地为可以继续修改的项目文件。target 缺省为当前目录；允许目录中已有平台的 .agent 元数据，" +
			"但只要模板文件与现有文件冲突就会停止，不会静默覆盖。",
		Example: `blade template materialize react-fastapi .
blade template materialize agent-native-app ./my-app`,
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

			var (
				count  int
				source string
				err    error
			)
			if local, ok, findErr := findLocalTemplate(id); findErr != nil {
				return findErr
			} else if ok {
				count, err = copyTemplateDir(local.LocalPath, target)
				source = "solution"
			} else {
				cli, clientErr := newClient()
				if clientErr != nil {
					return clientErr
				}
				archive, downloadErr := cli.GetBinary("/api/app-dev/templates/"+pathEscape(id)+"/download", nil)
				if downloadErr != nil {
					return downloadErr
				}
				count, err = extractTemplateZip(archive, target)
				source = "hub"
			}
			if err != nil {
				return client.NewInputError("模板落地失败：%v", err)
			}
			abs, err := filepath.Abs(target)
			if err != nil {
				return client.NewInputError("无法解析目标目录：%v", err)
			}
			result := templateMaterializeResult{ID: id, Source: source, Path: abs, Files: count}
			return format.Render(os.Stdout, currentFormatOptions(), result, renderTemplateMaterialize)
		},
	}
}

func loadLocalTemplates() ([]templateMeta, error) {
	root, ok, err := findLocalTemplatesRoot()
	if err != nil || !ok {
		return nil, err
	}
	entries, err := os.ReadDir(root)
	if err != nil {
		return nil, fmt.Errorf("读取 Solution 模板失败：%w", err)
	}
	items := make([]templateMeta, 0, len(entries))
	for _, entry := range entries {
		if !entry.IsDir() {
			continue
		}
		item, err := readLocalTemplate(filepath.Join(root, entry.Name()), entry.Name())
		if err != nil {
			return nil, err
		}
		items = append(items, item)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].ID < items[j].ID })
	return items, nil
}

func findLocalTemplate(id string) (templateMeta, bool, error) {
	items, err := loadLocalTemplates()
	if err != nil {
		return templateMeta{}, false, err
	}
	for _, item := range items {
		if item.ID == id {
			return item, true, nil
		}
	}
	return templateMeta{}, false, nil
}

func findLocalTemplatesRoot() (string, bool, error) {
	current, err := os.Getwd()
	if err != nil {
		return "", false, fmt.Errorf("无法读取当前目录：%w", err)
	}
	current, err = filepath.Abs(current)
	if err != nil {
		return "", false, fmt.Errorf("无法解析当前目录：%w", err)
	}
	for {
		candidate := filepath.Join(current, filepath.FromSlash(localTemplatesRelativePath))
		if info, statErr := os.Stat(candidate); statErr == nil && info.IsDir() {
			return candidate, true, nil
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", false, nil
		}
		current = parent
	}
}

func readLocalTemplate(dir, fallbackID string) (templateMeta, error) {
	item := templateMeta{ID: fallbackID, Title: fallbackID, Source: "solution", LocalPath: dir}
	raw, err := os.ReadFile(filepath.Join(dir, localTemplateManifest))
	if err != nil {
		if os.IsNotExist(err) {
			return item, nil
		}
		return templateMeta{}, fmt.Errorf("读取模板 %s 的说明失败：%w", fallbackID, err)
	}
	if err := yaml.Unmarshal(raw, &item); err != nil {
		return templateMeta{}, fmt.Errorf("解析模板 %s 的说明失败：%w", fallbackID, err)
	}
	item.ID = strings.TrimSpace(item.ID)
	if item.ID == "" {
		item.ID = fallbackID
	}
	if item.ID != fallbackID {
		return templateMeta{}, fmt.Errorf("模板目录 %s 与清单 id %s 不一致", fallbackID, item.ID)
	}
	if strings.TrimSpace(item.Title) == "" {
		item.Title = item.ID
	}
	item.Source = "solution"
	item.LocalPath = dir
	return item, nil
}

func fromHubTemplate(item hubTemplateMeta) templateMeta {
	return templateMeta{
		ID:           item.Slug,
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

func copyTemplateDir(source, target string) (int, error) {
	files := make([]string, 0)
	err := filepath.WalkDir(source, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if path == source || entry.Name() == localTemplateManifest {
			return nil
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return fmt.Errorf("模板包含不支持的符号链接：%s", path)
		}
		if !entry.IsDir() {
			files = append(files, path)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	if len(files) > maxTemplateFiles {
		return 0, fmt.Errorf("模板文件过多（最多 %d 个）", maxTemplateFiles)
	}
	for _, sourcePath := range files {
		rel, _ := filepath.Rel(source, sourcePath)
		destination := filepath.Join(target, rel)
		if _, err := os.Lstat(destination); err == nil {
			return 0, fmt.Errorf("目标文件已存在：%s", destination)
		} else if !os.IsNotExist(err) {
			return 0, err
		}
	}
	for _, sourcePath := range files {
		rel, _ := filepath.Rel(source, sourcePath)
		destination := filepath.Join(target, rel)
		if err := copyTemplateFile(sourcePath, destination); err != nil {
			return 0, err
		}
	}
	return len(files), nil
}

func copyTemplateFile(source, destination string) error {
	info, err := os.Stat(source)
	if err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Dir(destination), 0o755); err != nil {
		return err
	}
	in, err := os.Open(source)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(destination, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	return closeErr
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
		if rel == "" || filepath.Base(rel) == localTemplateManifest {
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
	for _, item := range files {
		destination := filepath.Join(target, item.rel)
		if _, err := os.Lstat(destination); err == nil {
			return 0, fmt.Errorf("目标文件已存在：%s", destination)
		} else if !os.IsNotExist(err) {
			return 0, err
		}
	}
	for _, item := range files {
		if err := extractTemplateFile(item.info, filepath.Join(target, item.rel)); err != nil {
			return 0, err
		}
	}
	return len(files), nil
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
	for _, warning := range result.Warnings {
		fmt.Fprintf(&b, "warning: %s\n", warning)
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
	return fmt.Sprintf("materialized %s from %s to %s (%d files)\n", result.ID, result.Source, result.Path, result.Files)
}
