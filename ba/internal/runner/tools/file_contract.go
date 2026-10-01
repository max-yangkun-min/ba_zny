package tools

import (
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

func (d *Dispatcher) skillFileFeedback(filename, content string) (string, error) {
	filename = d.resolvePath(filename)
	if d.windowsFilePaths() {
		filename = strings.ReplaceAll(filename, `\`, "/")
	}
	if path.Base(filename) != "SKILL.md" || path.Base(path.Dir(filename)) != "skill_data" {
		return "", nil
	}
	return validateSkillMD(content)
}

func (d *Dispatcher) writeFileTags(value any) []string {
	// Native desktop writes never applied sandbox origin/business tags.
	if d.spec.PathNamespace == "native" || d.spec.RuntimeType == "daemon" {
		return nil
	}
	tags := workspace.NormalizeFileTags(value)
	if len(tags) == 0 {
		return []string{"AI 生成"}
	}
	return tags
}

// Only this file boundary knows the runtime workspace. Absolute file paths are
// useful result metadata, but must not become relative UI invalidation keys.
func (d *Dispatcher) fileChangeMetadata(filename string) map[string]any {
	resolved := d.resolvePath(filename)
	metadata := map[string]any{"path": resolved, "workspace_changed": true}
	root := d.spec.WorkspaceRoot
	if root == "" {
		root = d.cwd()
	}
	windows := d.windowsFilePaths()
	if windows {
		resolved = strings.ReplaceAll(resolved, `\`, "/")
		root = strings.ReplaceAll(root, `\`, "/")
	}
	root = strings.TrimSuffix(path.Clean(root), "/") + "/"
	resolved = path.Clean(resolved)
	inside := strings.HasPrefix(resolved, root)
	if windows {
		inside = strings.HasPrefix(strings.ToLower(resolved), strings.ToLower(root))
	}
	if inside {
		metadata["changed_paths"] = []string{resolved[len(root):]}
	}
	return metadata
}

func (d *Dispatcher) windowsFilePaths() bool {
	return d.spec.PathNamespace == "native" && (strings.Contains(d.cwd(), `\`) || len(d.cwd()) >= 2 && d.cwd()[1] == ':')
}
