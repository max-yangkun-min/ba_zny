package artifact

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	queryResultsDir     = "data/query_results"
	maxPreviewChars     = 1_200
	maxCommonFields     = 40
	maxResultFieldChars = 120
)

var unsafeFilenamePart = regexp.MustCompile(`[^a-zA-Z0-9_.-]+`)

func saveQueryResult(content []byte, mode, sourceFile, suffix string) (string, error) {
	if len(content) > maxMaterializedBytes {
		return "", fmt.Errorf("查询输出超过派生结果文件上限（%d 字节）", maxMaterializedBytes)
	}
	root, err := filepath.Abs(".")
	if err != nil {
		return "", fmt.Errorf("解析工作区: %w", err)
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return "", fmt.Errorf("解析工作区真实路径: %w", err)
	}
	realTargetDir, err := ensureWorkspaceDir(root, "data", "query_results")
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256(content)
	sourceName := strings.Trim(unsafeFilenamePart.ReplaceAllString(strings.TrimSuffix(filepath.Base(sourceFile), filepath.Ext(sourceFile)), "_"), "._-")
	if sourceName == "" {
		sourceName = "result"
	}
	if len(sourceName) > 40 {
		sourceName = sourceName[:40]
	}
	name := fmt.Sprintf("%s-%s_%s_%s%s", time.Now().Format("150405"), hex.EncodeToString(digest[:4]), mode, sourceName, suffix)
	target := filepath.Join(realTargetDir, name)
	temporary, err := os.CreateTemp(realTargetDir, ".query-result-*")
	if err != nil {
		return "", fmt.Errorf("创建临时查询结果: %w", err)
	}
	temporaryName := temporary.Name()
	defer os.Remove(temporaryName)
	if err := temporary.Chmod(0o644); err != nil {
		_ = temporary.Close()
		return "", fmt.Errorf("设置查询结果权限: %w", err)
	}
	if _, err := temporary.Write(content); err != nil {
		_ = temporary.Close()
		return "", fmt.Errorf("写入查询结果: %w", err)
	}
	if err := temporary.Close(); err != nil {
		return "", fmt.Errorf("关闭查询结果: %w", err)
	}
	if err := os.Rename(temporaryName, target); err != nil {
		return "", fmt.Errorf("保存查询结果: %w", err)
	}
	return filepath.ToSlash(filepath.Join(queryResultsDir, name)), nil
}

func ensureWorkspaceDir(root string, parts ...string) (string, error) {
	current := root
	for _, part := range parts {
		candidate := filepath.Join(current, part)
		if _, err := os.Lstat(candidate); err != nil {
			if !errors.Is(err, os.ErrNotExist) {
				return "", fmt.Errorf("读取查询结果目录: %w", err)
			}
			if err := os.Mkdir(candidate, 0o755); err != nil {
				return "", fmt.Errorf("创建查询结果目录: %w", err)
			}
		}
		realCandidate, err := filepath.EvalSymlinks(candidate)
		if err != nil {
			return "", fmt.Errorf("解析查询结果目录: %w", err)
		}
		relative, err := filepath.Rel(root, realCandidate)
		if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
			return "", errors.New("查询结果目录超出当前工作区")
		}
		info, err := os.Stat(realCandidate)
		if err != nil {
			return "", fmt.Errorf("读取查询结果目录信息: %w", err)
		}
		if !info.IsDir() {
			return "", errors.New("查询结果路径必须是目录")
		}
		current = realCandidate
	}
	return current, nil
}

func queryItemCount(value any, emissionCount int) int {
	if items, ok := value.([]any); ok {
		return len(items)
	}
	if emissionCount == 0 {
		return 0
	}
	return 1
}

func summarizeJSONResult(value any) (string, []string, string) {
	items, isArray := value.([]any)
	if !isArray {
		if value == nil {
			items = []any{}
		} else {
			items = []any{value}
		}
	}
	previewItems := items
	if len(previewItems) > 2 {
		previewItems = previewItems[:2]
	}
	previewBytes, _ := json.Marshal(previewItems)
	preview := truncateRunes(string(previewBytes), maxPreviewChars)
	return resultShape(value), commonResultFields(items), preview
}

func fitMaterializedResponse(result *QueryResult) {
	for {
		encoded, _ := json.Marshal(result)
		if len(encoded) <= maxResponseBytes {
			return
		}
		previewRunes := []rune(result.Preview)
		if len(previewRunes) > 100 {
			result.Preview = string(previewRunes[:max(100, len(previewRunes)/2)])
			continue
		}
		if len(result.CommonFields) > 0 {
			result.CommonFields = result.CommonFields[:len(result.CommonFields)-1]
			continue
		}
		if len(result.Columns) > 0 {
			result.Columns = result.Columns[:len(result.Columns)-1]
			result.ColumnsCut = true
			continue
		}
		return
	}
}

func resultShape(value any) string {
	items, ok := value.([]any)
	if !ok {
		return resultTypeName(value)
	}
	if len(items) == 0 {
		return "array<unknown>"
	}
	types := map[string]bool{}
	for _, item := range items[:min(len(items), 100)] {
		types[resultTypeName(item)] = true
	}
	names := make([]string, 0, len(types))
	for name := range types {
		names = append(names, name)
	}
	sort.Strings(names)
	return "array<" + strings.Join(names, " | ") + ">"
}

func commonResultFields(items []any) []string {
	var common map[string]bool
	order := []string{}
	for _, item := range items[:min(len(items), 100)] {
		object, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if common == nil {
			common = make(map[string]bool, len(object))
			for _, key := range sortedKeys(object) {
				common[key] = true
				order = append(order, key)
			}
			continue
		}
		for key := range common {
			if _, exists := object[key]; !exists {
				delete(common, key)
			}
		}
	}
	result := []string{}
	for _, key := range order {
		if common[key] {
			result = append(result, truncateRunes(key, maxResultFieldChars))
			if len(result) == maxCommonFields {
				break
			}
		}
	}
	return result
}

func resultTypeName(value any) string {
	switch value.(type) {
	case nil:
		return "null"
	case bool:
		return "boolean"
	case float64, int, int64, json.Number:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return fmt.Sprintf("%T", value)
	}
}
