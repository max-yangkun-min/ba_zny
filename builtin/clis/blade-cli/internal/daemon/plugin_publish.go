package daemon

import (
	"fmt"
	"path"
	"strings"
)

// publishPluginParams is intentionally narrower than the general file RPCs.
// The authenticated server may publish only a staged plugin into one daemon
// session; it cannot choose arbitrary source or destination paths.
type publishPluginParams struct {
	SessionRoot string              `json:"session_root"`
	Stage       string              `json:"stage"`
	Plugin      string              `json:"plugin"`
	Marker      string              `json:"marker"`
	Directories []string            `json:"directories"`
	Files       []pluginPublishFile `json:"files"`
}

type pluginPublishFile struct {
	Path string `json:"path"`
}

func (s *Server) publishPlugin(params publishPluginParams) error {
	if err := s.validatePluginPublish(params); err != nil {
		return err
	}
	return publishPluginSafely(params)
}

func (s *Server) validatePluginPublish(params publishPluginParams) error {
	if _, err := s.pluginSessionRoot(params.SessionRoot); err != nil {
		return err
	}
	if !safePluginSegment(params.Stage) || !strings.HasPrefix(params.Stage, ".mcp-stage-") {
		return fmt.Errorf("invalid plugin publication stage")
	}
	if !safePluginSegment(params.Plugin) {
		return fmt.Errorf("invalid plugin name")
	}
	if !safePluginSegment(params.Marker) {
		return fmt.Errorf("invalid plugin publication marker")
	}
	for _, directory := range params.Directories {
		if err := validatePluginRelativePath(directory); err != nil {
			return fmt.Errorf("invalid plugin directory %q: %w", directory, err)
		}
	}
	for _, file := range params.Files {
		if err := validatePluginRelativePath(file.Path); err != nil {
			return fmt.Errorf("invalid plugin file %q: %w", file.Path, err)
		}
	}
	return nil
}

func (s *Server) pluginSessionRoot(raw string) (string, error) {
	root, err := s.resolvePath(raw, false)
	if err != nil {
		return "", fmt.Errorf("resolve plugin session root: %w", err)
	}
	runtimeRoot := path.Clean(strings.ReplaceAll(s.home, `\`, `/`) + "/.blade/runtime")
	candidate := path.Clean(strings.ReplaceAll(root, `\`, `/`))
	prefix := strings.TrimSuffix(runtimeRoot, "/") + "/"
	if !strings.HasPrefix(strings.ToLower(candidate), strings.ToLower(prefix)) {
		return "", fmt.Errorf("plugin session root is outside daemon runtime")
	}
	rel := candidate[len(prefix):]
	if !safePluginSegment(rel) {
		return "", fmt.Errorf("plugin session root is outside daemon runtime")
	}
	return root, nil
}

func safePluginSegment(value string) bool {
	return value != "" && value != "." && value != ".." &&
		!strings.ContainsAny(value, `/\\`)
}

func validatePluginRelativePath(raw string) error {
	if raw == "" || strings.Contains(raw, `\`) {
		return fmt.Errorf("path must be a non-empty slash-separated relative path")
	}
	clean := path.Clean(raw)
	if clean != raw || clean == "." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return fmt.Errorf("path escapes publication root")
	}
	for _, part := range strings.Split(clean, "/") {
		if !safePluginSegment(part) {
			return fmt.Errorf("invalid path component")
		}
	}
	return nil
}
