package tools

import (
	"fmt"
	"mime"
	"path"
	"strings"

	"gopkg.in/yaml.v3"
)

func (d *Dispatcher) fileBasename(filename string) string {
	if d.windowsFilePaths() {
		filename = strings.ReplaceAll(filename, `\`, "/")
	}
	return path.Base(filename)
}

func (d *Dispatcher) artifactFilePath(filename, root string) string {
	if relative, ok := d.fileChangeMetadata(filename, root)["changed_paths"].([]string); ok && len(relative) > 0 {
		return relative[0]
	}
	// Only the sandbox workspace and home are mapped to the file panel.
	// Native files outside their workspace and container-only files have no preview.
	resolved := d.resolvePath(filename)
	if d.spec.PathNamespace != "native" && d.spec.RuntimeType != "daemon" {
		home := d.spec.RuntimeHome
		if home == "" {
			home = "/root"
		}
		if strings.HasPrefix(resolved, strings.TrimSuffix(home, "/")+"/") {
			return resolved
		}
	}
	return ""
}

func (d *Dispatcher) fileArtifact(filename, root, content string) map[string]any {
	filePath := d.artifactFilePath(filename, root)
	title := d.fileBasename(filename)
	if filePath == "" || title == "PLAN.yaml" {
		return nil
	}
	ext := strings.ToLower(path.Ext(title))
	contentType := artifactContentTypes[ext]
	if contentType == "" {
		contentType = mime.TypeByExtension(ext)
	}
	if value, _, ok := strings.Cut(contentType, ";"); ok {
		contentType = value
	}
	if contentType == "" {
		contentType = "file"
	}
	switch ext {
	case ".doc", ".docx", ".xls", ".xlsx", ".xlsm", ".xlsb", ".ppt", ".pptx", ".pptm", ".pdf":
		content = ""
	}
	if strings.HasPrefix(contentType, "image/") {
		content = ""
	}
	return map[string]any{"file_path": filePath, "content_type": contentType, "title": title, "content": content}
}

// Keep supported preview types independent of the runner image's MIME database.
var artifactContentTypes = map[string]string{
	".md": "text/markdown", ".markdown": "text/markdown", ".txt": "text/plain",
	".csv": "text/csv", ".tsv": "text/tab-separated-values",
	".doc": "application/msword", ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	".xls": "application/vnd.ms-excel", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	".xlsm": "application/vnd.ms-excel.sheet.macroenabled.12", ".xlsb": "application/vnd.ms-excel.sheet.binary.macroenabled.12",
	".ppt": "application/vnd.ms-powerpoint", ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
	".pptm": "application/vnd.ms-powerpoint.presentation.macroenabled.12",
}

func (d *Dispatcher) fileVisibilityGuidance(filename, root string) string {
	resolved := d.resolvePath(filename)
	var guidance []string
	if _, inside := d.fileChangeMetadata(filename, root)["changed_paths"]; !inside {
		if d.spec.PathNamespace != "native" && strings.HasPrefix(resolved, "/root/") {
			guidance = append(guidance, "提示：该文件位于当前工作空间之外。请告知用户在文件面板切换到“我的文件”，并前往 "+resolved+" 查看。")
		} else {
			guidance = append(guidance, "提示：该文件位于文件面板管理范围之外，可继续通过文件工具或 Bash 使用路径 "+resolved+"。")
		}
	}
	if d.windowsFilePaths() {
		resolved = strings.ReplaceAll(resolved, `\`, "/")
	}
	for _, part := range strings.Split(resolved, "/") {
		if strings.HasPrefix(part, ".") && part != "." && part != ".." {
			guidance = append(guidance, "提示：路径中包含以“.”开头的名称，文件树会自动隐藏该文件，用户无法直接看到。如需交付给用户，请改写到不含隐藏名称的路径。")
			break
		}
	}
	return strings.Join(guidance, "\n")
}

func planWriteFeedback(content string) string {
	var document yaml.Node
	if yaml.Unmarshal([]byte(content), &document) != nil || len(document.Content) == 0 {
		return ""
	}
	var lines []string
	var format func(*yaml.Node, string, string)
	format = func(steps *yaml.Node, indent, prefix string) {
		steps = resolveAlias(steps)
		if steps == nil {
			return
		}
		for i, step := range steps.Content {
			number := fmt.Sprintf("%s%d", prefix, i+1)
			label := strings.TrimSpace(resolveAlias(field(step, "label")).Value)
			if skill := resolveAlias(field(step, "skill")); nonempty(skill) {
				label += " [[" + skill.Value + "]]"
			}
			lines = append(lines, indent+"- "+number+". "+label)
			format(field(step, "children"), indent+"  ", number+".")
		}
	}
	format(field(document.Content[0], "steps"), "  ", "")
	return fmt.Sprintf("解析结果: 共识别 %d 个步骤\n%s", len(lines), strings.Join(lines, "\n"))
}
