package cmd

import (
	"encoding/base64"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/so2liu/blade-agent/cli/internal/client"
)

type textResourceFile struct {
	Path       string `json:"path"`
	Content    string `json:"content"`
	Encoding   string `json:"encoding,omitempty"`
	Executable bool   `json:"executable,omitempty"`
}

type skillUploadResult struct {
	Name        string `json:"name"`
	SkillDir    string `json:"skill_dir"`
	FileCount   int    `json:"file_count"`
	Overwritten bool   `json:"overwritten"`
}

type workspaceUploadResult struct {
	Uploaded []string `json:"uploaded"`
	Failed   []string `json:"failed"`
}

type localUploadFile struct {
	LocalPath     string
	WorkspacePath string
}

var skillNamePattern = regexp.MustCompile(`^[a-z0-9-]+/[a-z0-9-]+$`)

func readTextDirectory(root string, requireFiles bool) ([]textResourceFile, error) {
	return readResourceDirectory(root, requireFiles, false)
}

func readResourceDirectory(root string, requireFiles, skillFiles bool) ([]textResourceFile, error) {
	root = filepath.Clean(strings.TrimSpace(root))
	info, err := os.Stat(root)
	if err != nil {
		return nil, client.NewInputError("read %q: %v", root, err)
	}
	if !info.IsDir() {
		return nil, client.NewInputError("%q must be a directory", root)
	}
	files := make([]textResourceFile, 0)
	err = filepath.WalkDir(root, func(filePath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return client.NewInputError("symbolic links are not supported: %s", filePath)
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return client.NewInputError("unsupported file type: %s", filePath)
		}
		data, err := os.ReadFile(filePath)
		if err != nil {
			return err
		}
		content, encoding := string(data), ""
		if !utf8.Valid(data) || (skillFiles && strings.IndexByte(content, 0) >= 0) {
			if !skillFiles {
				return client.NewInputError("%s is not UTF-8 text", filePath)
			}
			content, encoding = base64.StdEncoding.EncodeToString(data), "base64"
		}
		fileInfo, err := entry.Info()
		if err != nil {
			return err
		}
		relative, err := filepath.Rel(root, filePath)
		if err != nil {
			return err
		}
		files = append(files, textResourceFile{
			Path:       filepath.ToSlash(relative),
			Content:    content,
			Encoding:   encoding,
			Executable: skillFiles && fileInfo.Mode().Perm()&0111 != 0,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if requireFiles && len(files) == 0 {
		return nil, client.NewInputError("%q contains no files", root)
	}
	return files, nil
}

func uploadLocalSkill(
	api *client.Client,
	sessionID, skillPath string,
) (skillUploadResult, error) {
	files, err := readResourceDirectory(skillPath, true, true)
	if err != nil {
		return skillUploadResult{}, err
	}
	hasSkillFile := false
	var skillMarkdown string
	for _, file := range files {
		if file.Path == "SKILL.md" {
			if file.Encoding == "base64" {
				return skillUploadResult{}, client.NewInputError("SKILL.md must be UTF-8 text")
			}
			hasSkillFile = true
			skillMarkdown = file.Content
			break
		}
	}
	if !hasSkillFile {
		return skillUploadResult{}, client.NewInputError("%q must contain SKILL.md", skillPath)
	}
	name := localSkillName(skillPath, skillMarkdown)
	var result skillUploadResult
	err = api.Post(
		"/api/sessions/"+pathEscape(sessionID)+"/skills:upload",
		map[string]any{"name": name, "files": files},
		&result,
	)
	return result, err
}

func localSkillName(skillPath, markdown string) string {
	inFrontmatter := false
	for index, line := range strings.Split(markdown, "\n") {
		trimmed := strings.TrimSpace(line)
		if index == 0 && trimmed == "---" {
			inFrontmatter = true
			continue
		}
		if inFrontmatter && trimmed == "---" {
			break
		}
		if inFrontmatter && strings.HasPrefix(trimmed, "name:") {
			name := strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "name:")), `"'`)
			if skillNamePattern.MatchString(name) {
				return name
			}
		}
	}
	base := strings.ToLower(filepath.Base(filepath.Clean(skillPath)))
	var slug strings.Builder
	lastDash := false
	for _, char := range base {
		valid := (char >= 'a' && char <= 'z') || (char >= '0' && char <= '9')
		if valid {
			slug.WriteRune(char)
			lastDash = false
		} else if !lastDash {
			slug.WriteByte('-')
			lastDash = true
		}
	}
	cleaned := strings.Trim(slug.String(), "-")
	if cleaned == "" {
		cleaned = "skill"
	}
	return "local/" + cleaned
}

func uploadWorkspaceSpecs(
	api *client.Client,
	sessionID string,
	specs []string,
) (workspaceUploadResult, error) {
	allFiles := make([]localUploadFile, 0)
	for _, spec := range specs {
		localPath, workspacePath, err := parseUploadSpec(spec)
		if err != nil {
			return workspaceUploadResult{}, err
		}
		files, err := collectLocalUpload(localPath, workspacePath)
		if err != nil {
			return workspaceUploadResult{}, err
		}
		allFiles = append(allFiles, files...)
	}
	return uploadWorkspaceFiles(api, sessionID, allFiles)
}

func uploadWorkspacePath(
	api *client.Client,
	sessionID, localPath, workspacePath string,
) (workspaceUploadResult, error) {
	files, err := collectLocalUpload(localPath, workspacePath)
	if err != nil {
		return workspaceUploadResult{}, err
	}
	return uploadWorkspaceFiles(api, sessionID, files)
}

func uploadWorkspaceFiles(
	api *client.Client,
	sessionID string,
	files []localUploadFile,
) (workspaceUploadResult, error) {
	if len(files) == 0 {
		return workspaceUploadResult{}, client.NewInputError("no files to upload")
	}
	multipartFiles := make([]client.MultipartFile, 0, len(files))
	paths := make([]string, 0, len(files))
	for _, file := range files {
		multipartFiles = append(multipartFiles, client.MultipartFile{
			Name: filepath.Base(file.LocalPath),
			Path: file.LocalPath,
		})
		paths = append(paths, file.WorkspacePath)
	}
	var result workspaceUploadResult
	err := api.PostMultipartFiles(
		"/api/sessions/"+pathEscape(sessionID)+"/upload/",
		nil,
		multipartFiles,
		paths,
		&result,
		10*time.Minute,
	)
	if err != nil {
		return result, err
	}
	if len(result.Failed) > 0 {
		return result, client.NewInputError("upload failed for: %s", strings.Join(result.Failed, ", "))
	}
	return result, nil
}

func parseUploadSpec(spec string) (string, string, error) {
	spec = strings.TrimSpace(spec)
	if spec == "" {
		return "", "", client.NewInputError("--file must not be empty")
	}
	if _, err := os.Stat(spec); err == nil {
		return spec, "", nil
	}
	for index := strings.LastIndex(spec, "="); index > 0; index = strings.LastIndex(spec[:index], "=") {
		localPath := spec[:index]
		if _, err := os.Stat(localPath); err == nil {
			workspacePath := strings.TrimSpace(spec[index+1:])
			if workspacePath == "" {
				return "", "", client.NewInputError("workspace path is empty in --file %q", spec)
			}
			return localPath, workspacePath, nil
		}
	}
	return "", "", client.NewInputError("local path does not exist in --file %q", spec)
}

func collectLocalUpload(localPath, workspacePath string) ([]localUploadFile, error) {
	localPath = filepath.Clean(strings.TrimSpace(localPath))
	info, err := os.Lstat(localPath)
	if err != nil {
		return nil, client.NewInputError("read %q: %v", localPath, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return nil, client.NewInputError("symbolic links are not supported: %s", localPath)
	}
	if !info.IsDir() {
		target := workspacePath
		if target == "" {
			target = filepath.Base(localPath)
		} else if strings.HasSuffix(target, "/") {
			target += filepath.Base(localPath)
		}
		target, err = normalizeWorkspaceUploadPath(target)
		if err != nil {
			return nil, err
		}
		return []localUploadFile{{LocalPath: localPath, WorkspacePath: target}}, nil
	}

	targetRoot := workspacePath
	if targetRoot == "" {
		targetRoot = filepath.Base(localPath)
	}
	targetRoot, err = normalizeWorkspaceUploadPath(targetRoot)
	if err != nil {
		return nil, err
	}
	files := make([]localUploadFile, 0)
	err = filepath.WalkDir(localPath, func(filePath string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return client.NewInputError("symbolic links are not supported: %s", filePath)
		}
		if entry.IsDir() {
			return nil
		}
		if !entry.Type().IsRegular() {
			return client.NewInputError("unsupported file type: %s", filePath)
		}
		relative, err := filepath.Rel(localPath, filePath)
		if err != nil {
			return err
		}
		target := strings.Trim(targetRoot+"/"+filepath.ToSlash(relative), "/")
		files = append(files, localUploadFile{LocalPath: filePath, WorkspacePath: target})
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(files) == 0 {
		return nil, client.NewInputError("%q contains no files", localPath)
	}
	return files, nil
}

func normalizeWorkspaceUploadPath(raw string) (string, error) {
	normalized := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	normalized = strings.Trim(normalized, "/")
	if normalized == "" {
		return "", client.NewInputError("workspace path must not be empty")
	}
	for _, part := range strings.Split(normalized, "/") {
		if part == "" || part == "." || part == ".." {
			return "", client.NewInputError("invalid workspace path %q", raw)
		}
	}
	if filepath.IsAbs(raw) {
		return "", client.NewInputError("workspace path must be relative: %q", raw)
	}
	return normalized, nil
}

func renderSkillUpload(data any) string {
	result, ok := data.(skillUploadResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	return fmt.Sprintf(
		"name: %s\nskill_dir: %s\nfile_count: %d\noverwritten: %t\n",
		result.Name,
		result.SkillDir,
		result.FileCount,
		result.Overwritten,
	)
}

func renderWorkspaceUpload(data any) string {
	result, ok := data.(workspaceUploadResult)
	if !ok {
		return fmt.Sprintf("%v\n", data)
	}
	var output strings.Builder
	for _, filePath := range result.Uploaded {
		fmt.Fprintf(&output, "uploaded: %s\n", filePath)
	}
	for _, filePath := range result.Failed {
		fmt.Fprintf(&output, "failed: %s\n", filePath)
	}
	return output.String()
}
