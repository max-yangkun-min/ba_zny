package server


import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/blade-hq/blade-agent/ba/internal/host/sessions"
	"gopkg.in/yaml.v3"
)

var exportSolutionLayoutTypes = map[string]struct{}{
	"default": {}, "skill-editor": {}, "solution-app": {}, "custom": {},
	"solution-editor": {}, "solution-editor2": {},
}

var removedSolutionLayoutTypes = map[string]struct{}{
	"blade-coa": {}, "chat-preview": {}, "chat-only": {},
}

var warnedRemovedLayouts sync.Map

func fallbackRemovedLayout(layout string) (string, bool) {
	if _, removed := removedSolutionLayoutTypes[layout]; removed {
		return "default", true
	}
	return layout, false
}

func warnRemovedLayoutOnce(layout string) {
	if _, seen := warnedRemovedLayouts.LoadOrStore(layout, struct{}{}); !seen {
		log.Printf("solution manifest: layout_type %q is removed, treated as default", layout)
	}
}

func normalizeSnapshotLayoutType(layout, label string) (string, error) {
	if fallback, removed := fallbackRemovedLayout(layout); removed {
		log.Printf("solution snapshot: %s layout_type %q is removed, treated as default", label, layout)
		return fallback, nil
	}
	if _, ok := exportSolutionLayoutTypes[layout]; !ok {
		return "", fmt.Errorf("%s has unsupported layout_type %q", label, layout)
	}
	return layout, nil
}

func validateExportSolutionSnapshot(source ExportSource, session sessions.Session) error {
	if !source.RequireSkillSnapshot {
		return nil
	}
	metadataRoot := strings.TrimSpace(source.Metadata)
	skillRoot := strings.TrimSpace(source.SkillSnapshot)
	if metadataRoot == "" || skillRoot == "" {
		return errors.New("solution snapshot is unavailable")
	}
	snapshotRoot := filepath.Join(metadataRoot, "session-solution")
	if err := requireSnapshotDirectory(skillRoot, "session Skill snapshot"); err != nil {
		return err
	}
	if _, err := os.Lstat(snapshotRoot); errors.Is(err, os.ErrNotExist) {
		if sessionUsesBuiltinSolution(session) {
			return validateBuiltinSkillSnapshot(skillRoot, session)
		}
		return fmt.Errorf("Solution snapshot is unavailable: %w", err)
	} else if err != nil {
		return fmt.Errorf("Solution snapshot is unavailable: %w", err)
	}
	if err := requireSnapshotDirectory(snapshotRoot, "Solution snapshot"); err != nil {
		return err
	}

	manifestData, err := readSnapshotFile(snapshotRoot, "solution.yaml", "Solution manifest")
	if err != nil {
		return err
	}
	manifest, err := decodeSnapshotMapping(manifestData, "solution.yaml")
	if err != nil {
		return err
	}
	expectedID, err := sessionSolutionManifestID(session)
	if err != nil {
		return err
	}
	manifestID, err := requiredSnapshotString(manifest, "id", "solution.yaml")
	if err != nil {
		return err
	}
	if expectedID != "" && manifestID != expectedID {
		return fmt.Errorf("Solution snapshot id %q does not match session identity %q", manifestID, expectedID)
	}
	for _, field := range []string{"name", "version"} {
		if _, err := requiredSnapshotString(manifest, field, "solution.yaml"); err != nil {
			return err
		}
	}
	if version, ok := snapshotInteger(manifest["manifest_version"]); !ok || version != 3 {
		return errors.New("solution.yaml has unsupported or missing manifest_version; expected 3")
	}
	layout, err := requiredSnapshotString(manifest, "layout_type", "solution.yaml")
	if err != nil {
		return err
	}
	if _, err := normalizeSnapshotLayoutType(layout, "solution.yaml"); err != nil {
		return err
	}
	if mode, ok := optionalSnapshotString(manifest, "initial_mode"); ok && mode != "planning" && mode != "executing" {
		return fmt.Errorf("solution.yaml has unsupported initial_mode %q", mode)
	}
	solutionImported, err := snapshotStringList(manifest, "imported_skills", false, "solution.yaml")
	if err != nil {
		return err
	}
	for _, skillID := range solutionImported {
		if !validSnapshotSkillID(skillID) {
			return fmt.Errorf("solution.yaml contains invalid imported skill id %q", skillID)
		}
	}
	if err := validateSnapshotOptionalFields(manifest, "solution.yaml", true); err != nil {
		return err
	}
	if _, ok := manifest["system_prompt"]; ok {
		return errors.New("solution.yaml must not inline system_prompt")
	}
	if _, ok := manifest["path"]; ok {
		return errors.New("solution.yaml must not use path")
	}
	if err := validateOptionalSnapshotUI(snapshotRoot); err != nil {
		return err
	}

	roleIDs, err := snapshotStringList(manifest, "roles", true, "solution.yaml")
	if err != nil {
		return err
	}
	if len(roleIDs) == 0 {
		return errors.New("solution.yaml roles is required")
	}
	roles := make(map[string]exportSnapshotRole, len(roleIDs))
	for _, roleID := range roleIDs {
		if !validSnapshotPart(roleID) {
			return fmt.Errorf("solution.yaml contains invalid role id %q", roleID)
		}
		if _, exists := roles[roleID]; exists {
			return fmt.Errorf("solution.yaml has duplicate role id %q", roleID)
		}
		roleRoot := filepath.Join(snapshotRoot, "roles", filepath.FromSlash(roleID))
		if err := requireSnapshotDirectory(roleRoot, "role "+roleID); err != nil {
			return err
		}
		roleData, readErr := readSnapshotFile(snapshotRoot, filepath.Join("roles", roleID, "role.yaml"), "role "+roleID)
		if readErr != nil {
			return readErr
		}
		role, decodeErr := decodeSnapshotMapping(roleData, "role "+roleID+"/role.yaml")
		if decodeErr != nil {
			return decodeErr
		}
		loadedID, idErr := requiredSnapshotString(role, "id", "role "+roleID+"/role.yaml")
		if idErr != nil {
			return idErr
		}
		if loadedID != roleID {
			return fmt.Errorf("role %q has mismatched id %q", roleID, loadedID)
		}
		for _, field := range []string{"name", "version"} {
			if _, fieldErr := requiredSnapshotString(role, field, "role "+roleID+"/role.yaml"); fieldErr != nil {
				return fieldErr
			}
		}
		if _, ok := role["skills"]; ok {
			return fmt.Errorf("role %q must use local_skills, not skills", roleID)
		}
		if privateRoot := filepath.Join(roleRoot, "skills"); snapshotPathExists(privateRoot) {
			return fmt.Errorf("role %q contains unsupported private skills directory", roleID)
		}
		if err := validateSnapshotOptionalFields(role, "role "+roleID+"/role.yaml", false); err != nil {
			return err
		}
		localSkills, listErr := snapshotStringList(role, "local_skills", false, "role "+roleID+"/role.yaml")
		if listErr != nil {
			return listErr
		}
		importedSkills, listErr := snapshotStringList(role, "imported_skills", false, "role "+roleID+"/role.yaml")
		if listErr != nil {
			return listErr
		}
		for _, skillID := range localSkills {
			if !validSnapshotSkillID(skillID) {
				return fmt.Errorf("role %q contains invalid local skill id %q", roleID, skillID)
			}
			if !snapshotSkillSourceExists(snapshotRoot, skillID) {
				return fmt.Errorf("role %q local skill %q is missing SKILL.md", roleID, skillID)
			}
		}
		for _, skillID := range importedSkills {
			if !validSnapshotSkillID(skillID) {
				return fmt.Errorf("role %q contains invalid imported skill id %q", roleID, skillID)
			}
		}
		if err := validateSnapshotRoleSkillCollisions(manifestID, roleID, localSkills, importedSkills, solutionImported); err != nil {
			return err
		}
		roles[roleID] = exportSnapshotRole{localSkills: localSkills, importedSkills: importedSkills}
	}

	selectedID := "default"
	if session.BizRoleID != nil && strings.TrimSpace(*session.BizRoleID) != "" {
		selectedID = strings.TrimSpace(*session.BizRoleID)
	}
	selected, ok := roles[selectedID]
	if !ok {
		return fmt.Errorf("session role %q does not exist in Solution snapshot", selectedID)
	}

	requiredRuntimeSkills := append([]string(nil), solutionImported...)
	requiredRuntimeSkills = append(requiredRuntimeSkills, selected.importedSkills...)
	for _, skillID := range selected.localSkills {
		relative := skillID
		if manifestID == "solution_generate" && skillID == "solution_generate_guide" {
			relative = filepath.Join("builtin", "solution_generate_guide")
		}
		requiredRuntimeSkills = append(requiredRuntimeSkills, filepath.ToSlash(relative))
	}
	seen := make(map[string]string, len(requiredRuntimeSkills))
	for _, skillID := range requiredRuntimeSkills {
		if !validSnapshotSkillID(skillID) {
			return fmt.Errorf("invalid runtime skill id %q", skillID)
		}
		if previous, exists := seen[skillID]; exists {
			return fmt.Errorf("selected role %q has skill path conflict for %q (%s and runtime)", selectedID, skillID, previous)
		}
		seen[skillID] = "runtime"
		if !snapshotSkillRuntimeExists(skillRoot, skillID) {
			return fmt.Errorf("session Skill snapshot is missing %q/SKILL.md", skillID)
		}
	}
	return nil
}

type exportSnapshotRole struct {
	localSkills    []string
	importedSkills []string
}

func sessionSolutionManifestID(session sessions.Session) (string, error) {
	raw := strings.TrimSpace(string(session.SolutionIdentity))
	if raw != "" && raw != "null" {
		var identity struct {
			SolutionID string `json:"solution_id"`
		}
		if err := json.Unmarshal(session.SolutionIdentity, &identity); err != nil || strings.TrimSpace(identity.SolutionID) == "" {
			return "", errors.New("session contains an invalid Solution identity")
		}
		return strings.TrimSpace(identity.SolutionID), nil
	}
	if session.SolutionID == nil || strings.TrimSpace(*session.SolutionID) == "" {
		return "", errors.New("session is missing its Solution identity")
	}
	id := strings.TrimSpace(*session.SolutionID)
	if id == "default" {
		return "general_chat", nil
	}
	return id, nil
}

func sessionUsesBuiltinSolution(session sessions.Session) bool {
	_, rawRef := sessionIdentity(session)
	ref, ok := rawRef.(map[string]any)
	if !ok {
		return session.SolutionID != nil && strings.TrimSpace(*session.SolutionID) == "default"
	}
	source, _ := ref["source"].(string)
	if source != "builtin" {
		return false
	}
	name, _ := ref["name"].(string)
	expectedID, err := sessionSolutionManifestID(session)
	return err == nil && strings.TrimSpace(name) == expectedID
}

func validateBuiltinSkillSnapshot(skillRoot string, session sessions.Session) error {
	data, err := readSnapshotFile(skillRoot, ".sources.json", "built-in Skill snapshot manifest")
	if err != nil {
		return err
	}
	var payload struct {
		Version                   *int              `json:"version"`
		SolutionManagedSkills     *[]string         `json:"solution_managed_skills"`
		BuiltinSolutionGeneration map[string]string `json:"builtin_solution_generation"`
	}
	if err := json.Unmarshal(data, &payload); err != nil {
		return fmt.Errorf("built-in Skill snapshot manifest is invalid: %w", err)
	}
	if payload.Version == nil || *payload.Version != 1 {
		return errors.New("built-in Skill snapshot manifest has unsupported or missing version; expected 1")
	}
	if payload.SolutionManagedSkills == nil {
		return errors.New("built-in Skill snapshot manifest is missing solution_managed_skills")
	}
	if len(payload.BuiltinSolutionGeneration) != 4 {
		return errors.New("built-in Skill snapshot manifest is missing builtin_solution_generation")
	}
	for _, key := range []string{"solution_id", "solution_version", "role_id", "role_version"} {
		if strings.TrimSpace(payload.BuiltinSolutionGeneration[key]) == "" {
			return fmt.Errorf("built-in Skill snapshot manifest generation is missing %s", key)
		}
	}
	expectedID, err := sessionSolutionManifestID(session)
	if err != nil {
		return err
	}
	if payload.BuiltinSolutionGeneration["solution_id"] != expectedID {
		return fmt.Errorf("built-in Skill snapshot solution id %q does not match session identity %q", payload.BuiltinSolutionGeneration["solution_id"], expectedID)
	}
	roleID := "default"
	if session.BizRoleID != nil && strings.TrimSpace(*session.BizRoleID) != "" {
		roleID = strings.TrimSpace(*session.BizRoleID)
	}
	if payload.BuiltinSolutionGeneration["role_id"] != roleID {
		return fmt.Errorf("built-in Skill snapshot role %q does not match session role %q", payload.BuiltinSolutionGeneration["role_id"], roleID)
	}
	seen := make(map[string]struct{}, len(*payload.SolutionManagedSkills))
	for _, relative := range *payload.SolutionManagedSkills {
		if !validSnapshotSkillID(relative) {
			return fmt.Errorf("built-in Skill snapshot contains invalid managed path %q", relative)
		}
		if _, exists := seen[relative]; exists {
			return fmt.Errorf("built-in Skill snapshot contains duplicate managed path %q", relative)
		}
		seen[relative] = struct{}{}
		if !snapshotSkillRuntimeExists(skillRoot, relative) {
			return fmt.Errorf("built-in Skill snapshot is missing %q/SKILL.md", relative)
		}
	}
	return nil
}

func requireSnapshotDirectory(path, label string) error {
	info, err := os.Lstat(path)
	if err != nil {
		return fmt.Errorf("%s is unavailable: %w", label, err)
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%s contains a symbolic link", label)
	}
	if !info.IsDir() {
		return fmt.Errorf("%s is not a directory", label)
	}
	return nil
}

func readSnapshotFile(root, relative, label string) ([]byte, error) {
	file, err := sessions.OpenRegularNoFollow(root, relative)
	if err != nil {
		return nil, fmt.Errorf("%s is unavailable: %w", label, err)
	}
	defer file.Close()
	data, err := io.ReadAll(file)
	if err != nil {
		return nil, fmt.Errorf("%s cannot be read: %w", label, err)
	}
	return data, nil
}

func decodeSnapshotMapping(data []byte, label string) (map[string]any, error) {
	var value map[string]any
	if err := yaml.Unmarshal(data, &value); err != nil {
		return nil, fmt.Errorf("%s is invalid: %w", label, err)
	}
	if value == nil {
		return nil, fmt.Errorf("%s must contain a mapping", label)
	}
	return value, nil
}

func requiredSnapshotString(value map[string]any, key, label string) (string, error) {
	raw, ok := value[key]
	if !ok {
		return "", fmt.Errorf("%s is missing required field %s", label, key)
	}
	text, ok := raw.(string)
	if !ok || strings.TrimSpace(text) == "" {
		return "", fmt.Errorf("%s field %s must be a non-empty string", label, key)
	}
	return strings.TrimSpace(text), nil
}

func optionalSnapshotString(value map[string]any, key string) (string, bool) {
	raw, ok := value[key]
	if !ok || raw == nil {
		return "", false
	}
	text, ok := raw.(string)
	if !ok {
		return "", false
	}
	text = strings.TrimSpace(text)
	if text == "" {
		return "", false
	}
	return text, true
}

func snapshotStringList(value map[string]any, key string, required bool, label string) ([]string, error) {
	raw, ok := value[key]
	if !ok || raw == nil {
		if required {
			return nil, fmt.Errorf("%s field %s is required", label, key)
		}
		return nil, nil
	}
	items, ok := raw.([]any)
	if !ok {
		return nil, fmt.Errorf("%s field %s must be a list of strings", label, key)
	}
	result := make([]string, 0, len(items))
	for _, item := range items {
		text, ok := item.(string)
		if !ok || strings.TrimSpace(text) == "" {
			return nil, fmt.Errorf("%s field %s must be a list of strings", label, key)
		}
		result = append(result, strings.TrimSpace(text))
	}
	return result, nil
}

func validateSnapshotOptionalFields(value map[string]any, label string, solution bool) error {
	for _, key := range []string{"description", "initial_message"} {
		if raw, ok := value[key]; ok && raw != nil {
			if _, valid := raw.(string); !valid {
				return fmt.Errorf("%s field %s must be a string", label, key)
			}
		}
	}
	if raw, ok := value["preview"]; ok && raw != nil {
		if err := validateSnapshotPreview(raw, label); err != nil {
			return err
		}
	}
	if raw, ok := value["layout_type"]; ok && raw != nil {
		layout, valid := raw.(string)
		if !valid {
			return fmt.Errorf("%s field layout_type must be a string", label)
		}
		layout = strings.TrimSpace(layout)
		if layout != "" {
			if _, err := normalizeSnapshotLayoutType(layout, label); err != nil {
				return err
			}
		}
	}
	if raw, ok := value["initial_mode"]; ok && raw != nil {
		mode, valid := raw.(string)
		if !valid {
			return fmt.Errorf("%s field initial_mode must be a string", label)
		}
		mode = strings.TrimSpace(mode)
		if mode != "" && mode != "planning" && mode != "executing" {
			return fmt.Errorf("%s has unsupported initial_mode %q", label, mode)
		}
	}
	if solution {
		for _, key := range []string{"skill_tools_enabled", "discoverable"} {
			if raw, ok := value[key]; ok && raw != nil {
				if _, valid := raw.(bool); !valid {
					return fmt.Errorf("%s field %s must be a boolean", label, key)
				}
			}
		}
		if raw, ok := value["data"]; ok && raw != nil {
			if _, valid := raw.(map[string]any); !valid {
				return fmt.Errorf("%s field data must be a mapping", label)
			}
		}
	}
	return nil
}

func validateSnapshotPreview(raw any, label string) error {
	preview, ok := raw.(map[string]any)
	if !ok {
		return fmt.Errorf("%s field preview must be a mapping", label)
	}
	urlValue, ok := preview["url"]
	if !ok {
		return fmt.Errorf("%s field preview.url is required", label)
	}
	urlText, ok := urlValue.(string)
	if !ok || strings.TrimSpace(urlText) == "" {
		return fmt.Errorf("%s field preview.url is required", label)
	}
	if title, ok := preview["title"]; ok && title != nil {
		if _, valid := title.(string); !valid {
			return fmt.Errorf("%s field preview.title must be a string", label)
		}
	}
	return nil
}

func validateSnapshotRoleSkillCollisions(
	solutionID, roleID string,
	localSkills, importedSkills, solutionImported []string,
) error {
	seen := make(map[string]string, len(localSkills)+len(importedSkills)+len(solutionImported))
	add := func(skillPath, source string) error {
		if previous, exists := seen[skillPath]; exists {
			return fmt.Errorf("role %q has skill path conflict for %q (%s and %s)", roleID, skillPath, previous, source)
		}
		seen[skillPath] = source
		return nil
	}
	for _, skillID := range solutionImported {
		if err := add(snapshotImportedSkillPath(skillID), "solution imported"); err != nil {
			return err
		}
	}
	for _, skillID := range localSkills {
		if err := add(snapshotLocalSkillPath(solutionID, skillID), "local"); err != nil {
			return err
		}
	}
	for _, skillID := range importedSkills {
		if err := add(snapshotImportedSkillPath(skillID), "role imported"); err != nil {
			return err
		}
	}
	return nil
}

func snapshotLocalSkillPath(solutionID, skillID string) string {
	if solutionID == "solution_generate" && skillID == "solution_generate_guide" {
		return "builtin/solution_generate_guide"
	}
	return skillID
}

func snapshotImportedSkillPath(skillID string) string {
	return skillID
}

func snapshotInteger(value any) (int64, bool) {
	switch number := value.(type) {
	case int:
		return int64(number), true
	case int8:
		return int64(number), true
	case int16:
		return int64(number), true
	case int32:
		return int64(number), true
	case int64:
		return number, true
	case uint:
		return int64(number), uint64(number) <= uint64(^uint64(0)>>1)
	case uint8:
		return int64(number), true
	case uint16:
		return int64(number), true
	case uint32:
		return int64(number), true
	case uint64:
		return int64(number), number <= uint64(^uint64(0)>>1)
	default:
		return 0, false
	}
}

func validSnapshotPart(value string) bool {
	return value != "" && value == strings.TrimSpace(value) && value != "." && value != ".." &&
		!strings.ContainsAny(value, `/\\:`) && !strings.ContainsRune(value, '\x00') &&
		!strings.ContainsFunc(value, func(r rune) bool { return r < 0x20 || r == 0x7f })
}

func validSnapshotSkillID(value string) bool {
	value = strings.TrimSpace(value)
	if value == "" || strings.HasPrefix(value, "/") || strings.HasSuffix(value, "/") || strings.ContainsRune(value, '\x00') || strings.ContainsRune(value, '\\') {
		return false
	}
	for _, part := range strings.Split(value, "/") {
		if !validSnapshotPart(part) {
			return false
		}
	}
	return true
}

func snapshotSkillSourceExists(snapshotRoot, skillID string) bool {
	return snapshotRegularExists(snapshotRoot, filepath.Join("skills", filepath.FromSlash(skillID), "SKILL.md")) ||
		snapshotRegularExists(snapshotRoot, filepath.Join("skills", "builtin", filepath.FromSlash(skillID), "SKILL.md"))
}

func snapshotSkillRuntimeExists(skillRoot, skillID string) bool {
	return snapshotRegularExists(skillRoot, filepath.Join(filepath.FromSlash(skillID), "SKILL.md"))
}

func snapshotRegularExists(root, relative string) bool {
	file, err := sessions.OpenRegularNoFollow(root, relative)
	if err != nil {
		return false
	}
	defer file.Close()
	info, err := file.Stat()
	return err == nil && info.Mode().IsRegular()
}

func snapshotPathExists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

func validateOptionalSnapshotUI(snapshotRoot string) error {
	info, err := os.Lstat(filepath.Join(snapshotRoot, "ui.json"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return errors.New("solution ui.json is not a regular file")
	}
	data, err := readSnapshotFile(snapshotRoot, "ui.json", "solution ui.json")
	if err != nil {
		return err
	}
	var value map[string]any
	if err := json.Unmarshal(data, &value); err != nil {
		return fmt.Errorf("solution ui.json is invalid: %w", err)
	}
	if value == nil {
		return errors.New("solution ui.json must contain an object")
	}
	if _, ok := value["branding"]; !ok {
		return errors.New("solution ui.json is missing required field branding")
	}
	return nil
}
