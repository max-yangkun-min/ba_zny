package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"

	"gopkg.in/yaml.v3"
)

// builtinCreation reads the packaged manifest and role. The Python helper is
// needed only to prepare a private package, skills, or an init script.
func (h *createSessionHandler) builtinCreation(ctx context.Context, session createdSession) (solution createSessionSolution, python bool, err error) {
	request := session.request
	if request.SolutionFiles != nil || derefString(request.SolutionAssetID) != "" || derefString(request.SolutionSnapshotID) != "" {
		return solution, true, nil
	}
	name := "general_chat"
	explicit := request.SolutionRef != nil || request.SolutionID != nil
	switch {
	case request.SolutionRef != nil:
		if request.SolutionRef.Source != "builtin" {
			return solution, true, nil
		}
		name = request.SolutionRef.Name
	case request.SolutionID != nil:
		name = strings.TrimSpace(*request.SolutionID)
	}
	if !validSolutionPart(name) {
		return solution, true, nil
	}
	root := filepath.Join(h.repo, "host", "src", "blade_agent", "host", "solutions", "builtin", name)
	var manifest map[string]any
	if err := readCreateYAML(filepath.Join(root, "solution.yaml"), &manifest); err != nil {
		if errors.Is(err, os.ErrNotExist) && explicit {
			return solution, true, nil
		}
		return solution, false, err
	}
	if request.Anonymous && name == "app-dev" {
		return solution, false, createError(http.StatusUnprocessableEntity, "匿名会话暂不支持软件工厂，请创建普通对话")
	}
	if session.group != "" && name != "general_chat" {
		return solution, false, createError(http.StatusUnprocessableEntity, "工厂/Solution 会话不能加入工作空间")
	}
	var roles []string
	for _, role := range createStringList(manifest["roles"]) {
		if validSolutionPart(role) {
			roles = append(roles, role)
		}
	}
	chosen := derefString(request.BizRoleID)
	if explicit {
		whitelist, err := h.sessions.reader.BizRoleWhitelist(ctx, session.creator, name)
		if err != nil {
			return solution, false, err
		}
		if whitelist != nil {
			allowed := make(map[string]bool, len(whitelist))
			for _, role := range whitelist {
				allowed[role] = true
			}
			var filtered []string
			for _, role := range roles {
				if allowed[role] {
					filtered = append(filtered, role)
				}
			}
			roles = filtered
		}
	}
	if len(roles) == 0 {
		return solution, false, createError(http.StatusForbidden, "当前 Solution 没有可用角色")
	}
	if request.BizRoleID == nil {
		if len(roles) != 1 {
			return solution, false, createError(http.StatusUnprocessableEntity, "当前 Solution 必须填写 biz_role_id")
		}
		chosen = roles[0]
	}
	allowed := false
	for _, role := range roles {
		if chosen == role {
			allowed = true
			break
		}
	}
	if !allowed {
		return solution, false, createError(http.StatusForbidden, "当前用户无权使用该角色")
	}
	roleDir := filepath.Join(root, "roles", chosen)
	var role map[string]any
	if err := readCreateYAML(filepath.Join(roleDir, "role.yaml"), &role); err != nil {
		return solution, false, err
	}
	initInfo, initErr := os.Stat(filepath.Join(roleDir, "init", "run.sh"))
	if initErr != nil && !errors.Is(initErr, os.ErrNotExist) {
		return solution, false, initErr
	}
	if initErr == nil && initInfo.Mode().IsRegular() ||
		len(createStringList(role["local_skills"]))+len(createStringList(role["imported_skills"]))+
			len(createStringList(manifest["local_skills"]))+len(createStringList(manifest["imported_skills"])) > 0 {
		if !explicit {
			return solution, false, errors.New("default builtin Solution requires explicit preparation")
		}
		return solution, true, nil
	}
	identity, _ := json.Marshal(map[string]any{
		"solution_id": name, "source_ref": map[string]string{"source": "builtin", "name": name},
	})
	prompt, err := os.ReadFile(filepath.Join(roleDir, "AGENTS.md.j2"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return solution, false, err
	}
	mode := stringOr(optionalRoleValue(role, manifest, "initial_mode"), "executing")
	return createSessionSolution{
		Identity: identity, Role: chosen, Mode: mode,
		setup: map[string]any{
			"version": 1, "solution_identity": json.RawMessage(identity),
			"solution_version": manifest["version"], "biz_role_id": chosen,
			"biz_role_name": role["name"], "biz_role_version": role["version"],
			"local_skills":    createStringList(role["local_skills"]),
			"imported_skills": createStringList(role["imported_skills"]),
			"prefill_skills":  createStringList(role["prefill_skills"]),
			"role_setup_dir":  roleDir, "layout_type": normalizedLayout(optionalRoleValue(role, manifest, "layout_type")),
			"initial_mode": mode, "initial_message": optionalRoleValue(role, manifest, "initial_message"),
			"preview": expandEnvironmentValues(optionalRoleValue(role, manifest, "preview")), "prompt_source": string(prompt),
		},
	}, false, nil
}

func readCreateYAML(path string, document *map[string]any) error {
	data, err := os.ReadFile(path)
	if err != nil {
		return err
	}
	return yaml.Unmarshal(data, document)
}

func createStringList(value any) []string {
	items, _ := value.([]any)
	result := make([]string, 0, len(items))
	for _, entry := range items {
		if item, ok := entry.(string); ok {
			result = append(result, item)
		}
	}
	return result
}
