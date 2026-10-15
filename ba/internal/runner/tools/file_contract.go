package tools

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/blade-hq/blade-agent/ba/internal/host/workspace"
)

// Sandbox feedback used the canonical filesystem identity before the Go cutover.
// Resolve it at the execution owner, without changing the requested I/O path.
// Planning uses confined I/O.
func (d *Dispatcher) fileMutationPaths(ctx context.Context, filename string) (string, string, error) {
	filename, root := d.resolvePath(filename), d.workspaceRoot()
	if d.spec.Mode == "planning" {
		return filename, root, nil
	}
	canonical := func(value string) (string, error) {
		info, err := d.execution.Stat(ctx, value)
		if err != nil {
			return "", err
		}
		if info.CanonicalPath == "" {
			return "", fmt.Errorf("运行环境未返回文件的实际路径：%s", value)
		}
		return info.CanonicalPath, nil
	}
	filename, err := canonical(filename)
	if err != nil {
		return "", "", err
	}
	root, err = canonical(root)
	return filename, root, err
}

func (d *Dispatcher) skillFileFeedback(filename, content string) (string, error) {
	filename = d.resolvePath(filename)

	if path.Base(filename) != "SKILL.md" || path.Base(path.Dir(filename)) != "skill_data" {
		return "", nil
	}
	return validateSkillMD(content)
}

func (d *Dispatcher) writeFileTags(value any) []string {
	tags := workspace.NormalizeFileTags(value)
	if len(tags) == 0 {
		return []string{"AI 生成"}
	}
	return tags
}

// Only this file boundary knows the runtime workspace. Absolute file paths are
// useful result metadata, but must not become relative UI invalidation keys.
func (d *Dispatcher) fileChangeMetadata(filename, root string) map[string]any {
	resolved := d.resolvePath(filename)
	metadata := map[string]any{"path": resolved, "workspace_changed": true}

	root = strings.TrimSuffix(path.Clean(root), "/") + "/"
	resolved = path.Clean(resolved)
	inside := strings.HasPrefix(resolved, root)

	if inside {
		metadata["changed_paths"] = []string{resolved[len(root):]}
	}
	return metadata
}
