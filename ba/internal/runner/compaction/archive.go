package compaction

import (
	"bytes"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"unicode"

	"github.com/blade-hq/blade-agent/ba/internal/runner/serverapi"
)

const archiveThreshold = 10 * 1024

type archivedFile struct {
	ToolName     string `json:"tool_name"`
	Filename     string `json:"filename"`
	RelativePath string `json:"relative_path"`
	SizeBytes    int    `json:"size_bytes"`
}

type archivedCall struct {
	ToolCallID         string `json:"tool_call_id"`
	ToolName           string `json:"tool_name"`
	ArchivePath        string `json:"archive_path"`
	ReplacementContent string `json:"replacement_content"`
	EntryID            string `json:"entry_id,omitempty"`
}

type archivePlan struct {
	files    []archivedFile
	calls    []archivedCall
	tempDir  string
	finalDir string
	display  string
}

// prepareArchive writes large tool outputs to a temporary directory. Callers
// commit it immediately before the corresponding durable history entry, or
// discard it on any failed summary or cancellation.
func prepareArchive(workspace, sessionID string, spec serverapi.RunSpec, conversation []item, id string, includeAll bool) (*archivePlan, []item, error) {
	return prepareArchiveRange(workspace, sessionID, spec, conversation, id, includeAll, len(conversation), false)
}

func prepareFold(workspace, sessionID string, spec serverapi.RunSpec, conversation []item, id string, before int) (*archivePlan, []item, error) {
	return prepareArchiveRange(workspace, sessionID, spec, conversation, id, true, before, true)
}

func prepareArchiveRange(workspace, sessionID string, spec serverapi.RunSpec, conversation []item, id string, includeAll bool, before int, fold bool) (*archivePlan, []item, error) {
	root := spec.ArtifactsDir
	displayRoot := spec.ArtifactsDisplay
	if root == "" {
		root = filepath.Join(workspace, sessionID, "archive")
		displayRoot = "archive"
	}
	if displayRoot == "" {
		displayRoot = ".agent/artifacts"
	}
	plan := &archivePlan{files: []archivedFile{}, calls: []archivedCall{}, finalDir: filepath.Join(root, id), display: filepath.Join(displayRoot, id)}
	names := map[string]string{}
	sourceFiles := map[string]string{}
	for _, entry := range conversation {
		if entry.message["role"] != "assistant" {
			continue
		}
		calls, _ := entry.message["tool_calls"].([]any)
		for _, raw := range calls {
			call, _ := raw.(map[string]any)
			function, _ := call["function"].(map[string]any)
			callID, _ := call["id"].(string)
			name, _ := function["name"].(string)
			if callID != "" {
				names[callID] = name
				var arguments map[string]any
				if encoded, ok := function["arguments"].(string); ok {
					_ = json.Unmarshal([]byte(encoded), &arguments)
				}
				for _, key := range []string{"file_path", "path"} {
					if source, ok := arguments[key].(string); ok && source != "" {
						sourceFiles[callID] = source
						break
					}
				}
			}
		}
	}
	rewritten := make([]item, len(conversation))
	copy(rewritten, conversation)
	used := map[string]bool{}
	for index, entry := range conversation {
		if index >= before || entry.entry.Kind == "ask_user_answer" || entry.message["role"] != "tool" {
			continue
		}
		callID, _ := entry.message["tool_call_id"].(string)
		outer := names[callID]
		if !fold && (outer == "Agent" || outer == "fork:Agent") {
			continue
		}
		origin, _ := entry.message["_skill_origin"].(map[string]any)
		if !includeAll && origin == nil && outer != "RunSkillTool" {
			continue
		}
		name, _ := origin["tool_name"].(string)
		if name == "" {
			name = outer
		}
		if name == "" {
			name, _ = entry.message["name"].(string)
		}
		if name == "RunSkillTool" {
			var payload map[string]any
			switch value := entry.message["content"].(type) {
			case string:
				_ = json.Unmarshal([]byte(value), &payload)
			case map[string]any:
				payload = value
			}
			if inner, ok := payload["tool_name"].(string); ok && inner != "" {
				name = inner
			}
		}
		if name == "" {
			name = "tool"
		}
		name = sanitizeArchiveName(name, "tool")
		content, err := archiveJSON(entry.message["content"], false)
		if err != nil || (!fold && len(content) <= archiveThreshold) || (fold && len(content) < 1024) {
			continue
		}
		if plan.tempDir == "" {
			if err := os.MkdirAll(root, 0700); err != nil {
				return nil, nil, err
			}
			plan.tempDir, err = os.MkdirTemp(root, ".tmp-"+id+"-")
			if err != nil {
				return nil, nil, err
			}
		}
		stem := callID
		if stem == "" {
			stem = entry.entry.ID
		}
		if spec.ArtifactsDir == "" {
			var nonce [3]byte
			if _, err := rand.Read(nonce[:]); err != nil {
				return nil, nil, err
			}
			stem = name + "-" + hex.EncodeToString(nonce[:])
		}
		stem = sanitizeArchiveName(stem, "tool-call")
		filename := stem + ".json"
		for suffix := 2; used[filename]; suffix++ {
			filename = fmt.Sprintf("%s-%d.json", stem, suffix)
		}
		used[filename] = true
		path := filepath.Join(plan.tempDir, filename)
		document, _ := archiveJSON(map[string]any{"entry_id": entry.entry.ID,
			"tool_call_id": callID, "tool_name": name, "content": entry.message["content"]}, true)
		if err := os.WriteFile(path, document, 0600); err != nil {
			plan.discard()
			return nil, nil, err
		}
		relative := filepath.Join(plan.display, filename)
		file := archivedFile{ToolName: name, Filename: filename, RelativePath: relative, SizeBytes: len(content)}
		preview := ""
		if value, ok := entry.message["content"].(string); ok {
			preview = value
		} else {
			pretty, _ := archiveJSON(entry.message["content"], true)
			preview = string(pretty)
		}
		preview = strings.TrimSpace(strings.ReplaceAll(strings.ReplaceAll(preview, "\r\n", "\n"), "\r", "\n"))
		chars := []rune(preview)
		if len(chars) > 600 {
			preview = strings.TrimSpace(string(chars[:600])) + "..."
		}
		sourceLine := ""
		if source := sourceFiles[callID]; source != "" {
			sourceLine = "原始文件: " + source + "\n"
		}
		replacement := "[已归档工具结果]\n工具: " + name + "\n" + sourceLine + "预览: " + preview + "\n说明: 这是压缩后的工具结果。优先基于预览继续工作；如需更多细节，请读取原始业务文件，需要时可读取归档文件: " + relative
		if fold {
			// Keep a small orientation hint, with an accessible original for detail.
			if len(chars) > 120 {
				preview = string(chars[:120]) + "..."
			}
			replacement = "[历史工具结果已折叠] 工具: " + name + "; tool_call_id=" + callID + "\n预览: " + preview + "\n原文: " + relative
		}
		call := archivedCall{ToolCallID: callID, ToolName: name, ArchivePath: relative, ReplacementContent: replacement, EntryID: entry.entry.ID}
		plan.files = append(plan.files, file)
		plan.calls = append(plan.calls, call)
		copyMessage := make(map[string]any, len(entry.message))
		for key, value := range entry.message {
			copyMessage[key] = value
		}
		copyMessage["content"] = replacement
		rewritten[index].message = copyMessage
	}
	return plan, rewritten, nil
}

func sanitizeArchiveName(value, fallback string) string {
	var clean strings.Builder
	for _, char := range value {
		if unicode.IsLetter(char) || unicode.IsNumber(char) || char == '-' || char == '_' {
			clean.WriteRune(char)
		} else {
			clean.WriteByte('-')
		}
	}
	name := strings.Trim(clean.String(), "-_")
	if name == "" {
		return fallback
	}
	return name
}

func archiveJSON(value any, pretty bool) ([]byte, error) {
	var buffer bytes.Buffer
	encoder := json.NewEncoder(&buffer)
	encoder.SetEscapeHTML(false)
	if pretty {
		encoder.SetIndent("", "  ")
	}
	if err := encoder.Encode(value); err != nil {
		return nil, err
	}
	result := bytes.TrimSuffix(buffer.Bytes(), []byte{'\n'})
	if pretty {
		return result, nil
	}
	// Python json.dumps uses ", " and ": " separators by default.
	spaced := make([]byte, 0, len(result)+16)
	inString, escaped := false, false
	for _, char := range result {
		spaced = append(spaced, char)
		if inString {
			if escaped {
				escaped = false
			} else if char == '\\' {
				escaped = true
			} else if char == '"' {
				inString = false
			}
		} else if char == '"' {
			inString = true
		} else if char == ',' || char == ':' {
			spaced = append(spaced, ' ')
		}
	}
	return spaced, nil
}

func (p *archivePlan) commit() error {
	if p == nil || p.tempDir == "" {
		return nil
	}
	if err := os.Rename(p.tempDir, p.finalDir); err != nil {
		return err
	}
	p.tempDir = ""
	return nil
}

// A failed summary can still hand off a readable original instead of leaving
// an oversized thread stuck. This uses the same transaction as tool archives.
func (p *archivePlan) saveConversation(entries []item) error {
	root := filepath.Dir(p.finalDir)
	if p.tempDir == "" {
		if err := os.MkdirAll(root, 0700); err != nil {
			return err
		}
		var err error
		p.tempDir, err = os.MkdirTemp(root, ".tmp-context-")
		if err != nil {
			return err
		}
	}
	messages := make([]map[string]any, 0, len(entries))
	for _, entry := range entries {
		messages = append(messages, entry.message)
	}
	raw, err := archiveJSON(messages, true)
	if err != nil {
		return err
	}
	filename := "context-snapshot-" + newID() + ".json"
	if err := os.WriteFile(filepath.Join(p.tempDir, filename), raw, 0600); err != nil {
		return err
	}
	p.files = append(p.files, archivedFile{ToolName: "conversation", Filename: filename, RelativePath: filepath.Join(p.display, filename), SizeBytes: len(raw)})
	return nil
}

func (p *archivePlan) discard() {
	if p == nil {
		return
	}
	if p.tempDir != "" {
		_ = os.RemoveAll(p.tempDir)
	}
	if p.tempDir == "" && len(p.files) > 0 {
		_ = os.RemoveAll(p.finalDir)
	}
}
