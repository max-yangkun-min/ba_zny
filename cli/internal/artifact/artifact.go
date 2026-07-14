// Package artifact provides bounded, local inspection and querying of large files.
package artifact

import (
	"bufio"
	"bytes"
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/itchyny/gojq"
	"gopkg.in/yaml.v3"
)

const (
	maxFileBytes          = 256 * 1024 * 1024
	maxResponseBytes      = 7_000
	maxMaterializedBytes  = 32 * 1024 * 1024
	maxKeywords           = 20
	maxKeywordChars       = 500
	maxMatchesPerKeyword  = 10
	maxSnippetChars       = 320
	maxInspectSampleChars = 800
)

type Type string

const (
	TypeJSON  Type = "json"
	TypeYAML  Type = "yaml"
	TypeTOML  Type = "toml"
	TypeCSV   Type = "csv"
	TypeTSV   Type = "tsv"
	TypeJSONL Type = "jsonl"
	TypeText  Type = "text"
)

func (t Type) isTree() bool  { return t == TypeJSON || t == TypeYAML || t == TypeTOML }
func (t Type) isTable() bool { return t == TypeCSV || t == TypeTSV || t == TypeJSONL }

type Summary struct {
	OK           bool     `json:"ok"`
	FilePath     string   `json:"file_path"`
	DetectedType Type     `json:"detected_type"`
	TotalBytes   int64    `json:"total_bytes"`
	TotalChars   int      `json:"total_chars"`
	TotalLines   int      `json:"total_lines"`
	Columns      []string `json:"columns,omitempty"`
	RowCount     int      `json:"row_count,omitempty"`
	Structure    []string `json:"structure,omitempty"`
	Sample       string   `json:"sample,omitempty"`
	Guidance     string   `json:"guidance"`
}

type QueryOptions struct {
	Keywords []string
	Filter   string
	SQL      string
}

type Match struct {
	Path      []any  `json:"path,omitempty"`
	Kind      string `json:"kind,omitempty"`
	LineStart int    `json:"line_start,omitempty"`
	LineEnd   int    `json:"line_end,omitempty"`
	Snippet   string `json:"snippet"`
}

type KeywordResult struct {
	Keyword         string  `json:"keyword"`
	MatchCount      int     `json:"match_count"`
	ReturnedMatches int     `json:"returned_matches"`
	Truncated       bool    `json:"truncated"`
	Matches         []Match `json:"matches"`
}

type QueryResult struct {
	OK             bool             `json:"ok"`
	Mode           string           `json:"mode"`
	FilePath       string           `json:"file_path"`
	DetectedType   Type             `json:"detected_type"`
	AllFound       bool             `json:"all_found,omitempty"`
	KeywordResults []KeywordResult  `json:"results,omitempty"`
	Inline         *bool            `json:"inline,omitempty"`
	Result         any              `json:"result,omitempty"`
	Columns        []string         `json:"columns,omitempty"`
	ReturnedRows   int              `json:"returned_rows,omitempty"`
	Truncated      bool             `json:"truncated"`
	Rows           []map[string]any `json:"rows,omitempty"`
	EmissionCount  int              `json:"emission_count,omitempty"`
	ItemCount      int              `json:"item_count,omitempty"`
	ResultCount    int              `json:"result_count,omitempty"`
	ResultFile     string           `json:"result_file,omitempty"`
	ResultShape    string           `json:"result_shape,omitempty"`
	CommonFields   []string         `json:"common_fields,omitempty"`
	ColumnsCut     bool             `json:"columns_truncated,omitempty"`
	Preview        string           `json:"preview,omitempty"`
	OutputChars    int              `json:"output_chars,omitempty"`
	RetryHint      string           `json:"retry_hint,omitempty"`
}

type document struct {
	typ       Type
	data      any
	delimiter rune
}

func Inspect(path string) (Summary, error) {
	target, display, err := resolveWorkspaceFile(path)
	if err != nil {
		return Summary{}, err
	}
	content, info, err := readControlledFile(target)
	if err != nil {
		return Summary{}, err
	}
	doc, err := detectDocument(target, content)
	if err != nil {
		return Summary{}, err
	}
	summary := Summary{
		OK:           true,
		FilePath:     display,
		DetectedType: doc.typ,
		TotalBytes:   info.Size(),
		TotalChars:   utf8.RuneCount(content),
		TotalLines:   lineCount(content),
	}

	switch {
	case doc.typ.isTree():
		summary.Structure = describeTree(doc.data)
		summary.Sample = boundedJSONSample(doc.data)
		summary.Guidance = fmt.Sprintf(
			"使用 blade file query %s --filter '<jq>' 查询树状数据，或使用 --keywords <词> 定位字段和值。",
			shellQuote(display),
		)
	case doc.typ.isTable():
		summary.Columns, summary.RowCount, summary.Sample = tableSummary(content, doc)
		summary.Guidance = fmt.Sprintf(
			"使用 blade file query %s --sql 'SELECT ... FROM data LIMIT 20' 查询表格，表名固定为 data。",
			shellQuote(display),
		)
	default:
		summary.Sample = firstLinesSample(content, 8)
		summary.Guidance = fmt.Sprintf(
			"使用 blade file query %s --keywords <词> 按需定位内容；可重复传入 --keywords。",
			shellQuote(display),
		)
	}
	fitSummary(&summary)
	return summary, nil
}

func fitSummary(summary *Summary) {
	for {
		encoded, _ := json.Marshal(summary)
		if len(encoded) <= maxResponseBytes {
			return
		}
		if len(summary.Structure) > 0 {
			summary.Structure = summary.Structure[:len(summary.Structure)-1]
			continue
		}
		if utf8.RuneCountInString(summary.Sample) > 100 {
			summary.Sample = truncateRunes(summary.Sample, utf8.RuneCountInString(summary.Sample)/2)
			continue
		}
		if len(summary.Columns) > 0 {
			summary.Columns = summary.Columns[:len(summary.Columns)-1]
			continue
		}
		return
	}
}

func Query(path string, options QueryOptions) (QueryResult, error) {
	selected := 0
	if len(options.Keywords) > 0 {
		selected++
	}
	if strings.TrimSpace(options.Filter) != "" {
		selected++
	}
	if strings.TrimSpace(options.SQL) != "" {
		selected++
	}
	if selected != 1 {
		return QueryResult{}, errors.New("只能选择一种查询方式：--keywords、--filter 或 --sql")
	}

	target, display, err := resolveWorkspaceFile(path)
	if err != nil {
		return QueryResult{}, err
	}
	content, _, err := readControlledFile(target)
	if err != nil {
		return QueryResult{}, err
	}
	if len(options.Keywords) > 0 {
		keywords, err := normalizeKeywords(options.Keywords)
		if err != nil {
			return QueryResult{}, err
		}
		doc, err := detectDocument(target, content)
		if err != nil {
			doc = document{typ: TypeText}
		}
		var result QueryResult
		if doc.typ.isTree() {
			result = searchTree(display, doc.typ, doc.data, keywords)
		} else {
			result = searchText(display, doc.typ, content, keywords)
		}
		fitKeywordResponse(&result)
		return result, nil
	}

	doc, err := detectDocument(target, content)
	if err != nil {
		return QueryResult{}, err
	}

	if strings.TrimSpace(options.Filter) != "" {
		if !doc.typ.isTree() {
			return QueryResult{}, queryTypeError(doc.typ, "--filter")
		}
		result, emissionCount, err := runFilter(doc.data, options.Filter)
		if err != nil {
			return QueryResult{}, err
		}
		inline := true
		itemCount := queryItemCount(result, emissionCount)
		response := QueryResult{
			OK: true, Mode: "filter", FilePath: display, DetectedType: doc.typ,
			Inline: &inline, Result: result, EmissionCount: emissionCount,
			ItemCount: itemCount, ResultCount: itemCount,
		}
		if encoded, _ := json.Marshal(response); len(encoded) > maxResponseBytes {
			content, err := json.Marshal(result)
			if err != nil {
				return QueryResult{}, fmt.Errorf("序列化 JQ 查询结果: %w", err)
			}
			resultFile, err := saveQueryResult(content, "jq", display, ".json")
			if err != nil {
				return QueryResult{}, err
			}
			inline = false
			response.Inline = &inline
			response.Result = nil
			response.ResultFile = resultFile
			response.OutputChars = utf8.RuneCount(content)
			response.ResultShape, response.CommonFields, response.Preview = summarizeJSONResult(result)
			response.RetryHint = "完整查询结果已保存。请对 result_file 一次性投影回答问题所需字段；不要按 [0]、[1] 等数组索引逐项读取"
			fitMaterializedResponse(&response)
		}
		return response, nil
	}

	if !doc.typ.isTable() {
		return QueryResult{}, queryTypeError(doc.typ, "--sql")
	}
	return runSQL(target, display, doc.typ, options.SQL)
}

func resolveWorkspaceFile(path string) (string, string, error) {
	display := filepath.Clean(strings.TrimSpace(path))
	if display == "." || display == "" || filepath.IsAbs(display) {
		return "", display, errors.New("file-path 必须是当前工作区内的相对文件路径")
	}
	for _, part := range strings.Split(filepath.ToSlash(display), "/") {
		if part == ".." {
			return "", display, errors.New("file-path 不允许包含 ..")
		}
	}
	root, err := filepath.Abs(".")
	if err != nil {
		return "", display, fmt.Errorf("解析当前工作区: %w", err)
	}
	root, err = filepath.EvalSymlinks(root)
	if err != nil {
		return "", display, fmt.Errorf("解析当前工作区真实路径: %w", err)
	}
	target, err := filepath.Abs(display)
	if err != nil {
		return "", display, fmt.Errorf("解析文件路径: %w", err)
	}
	realTarget, err := filepath.EvalSymlinks(target)
	if err != nil {
		return "", display, fmt.Errorf("读取文件路径: %w", err)
	}
	relative, err := filepath.Rel(root, realTarget)
	if err != nil || relative == ".." || strings.HasPrefix(relative, ".."+string(filepath.Separator)) {
		return "", display, errors.New("文件路径超出当前工作区")
	}
	info, err := os.Stat(realTarget)
	if err != nil {
		return "", display, fmt.Errorf("读取文件信息: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", display, errors.New("file-path 必须指向普通文件")
	}
	return realTarget, filepath.ToSlash(display), nil
}

func readControlledFile(path string) ([]byte, os.FileInfo, error) {
	info, err := os.Stat(path)
	if err != nil {
		return nil, nil, err
	}
	if info.Size() > maxFileBytes {
		return nil, nil, fmt.Errorf("文件超过 %d MiB 安全上限", maxFileBytes/(1024*1024))
	}
	content, err := os.ReadFile(path)
	if err != nil {
		return nil, nil, fmt.Errorf("读取文件: %w", err)
	}
	if !utf8.Valid(content) {
		return nil, nil, errors.New("文件不是有效的 UTF-8 文本")
	}
	content = bytes.TrimPrefix(content, []byte{0xef, 0xbb, 0xbf})
	return content, info, nil
}

func detectDocument(path string, content []byte) (document, error) {
	ext := strings.ToLower(filepath.Ext(path))
	if (ext == ".jsonl" || ext == ".ndjson") && validJSONLSample(content) {
		return document{typ: TypeJSONL}, nil
	}
	if ext == ".csv" || ext == ".tsv" {
		if delimiter := detectDelimiter(content, ext); delimiter != 0 {
			kind := TypeCSV
			if delimiter == '\t' {
				kind = TypeTSV
			}
			return document{typ: kind, delimiter: delimiter}, nil
		}
	}

	var data any
	if json.Unmarshal(content, &data) == nil {
		return document{typ: TypeJSON, data: data}, nil
	}

	// Common prose and log extensions are authoritative. Timestamped log lines
	// contain colons and can otherwise look like YAML mappings to the heuristic.
	if isTextExtension(ext) {
		return document{typ: TypeText}, nil
	}
	if ext == ".toml" {
		data, err := parseTOML(content)
		if err != nil {
			return document{}, err
		}
		return document{typ: TypeTOML, data: data}, nil
	}
	if ext == ".yaml" || ext == ".yml" || looksLikeYAML(content) {
		if err := yaml.Unmarshal(content, &data); err == nil {
			return document{typ: TypeYAML, data: normalizeYAML(data)}, nil
		} else if ext == ".yaml" || ext == ".yml" {
			return document{}, fmt.Errorf("YAML 解析失败: %w", err)
		}
	}
	if ext == ".jsonl" || ext == ".ndjson" || looksLikeJSONL(content) {
		if validJSONLSample(content) {
			return document{typ: TypeJSONL}, nil
		}
	}
	if delimiter := detectDelimiter(content, ext); delimiter != 0 {
		kind := TypeCSV
		if delimiter == '\t' {
			kind = TypeTSV
		}
		return document{typ: kind, delimiter: delimiter}, nil
	}
	return document{typ: TypeText}, nil
}

func isTextExtension(ext string) bool {
	switch ext {
	case ".log", ".txt", ".md", ".rst":
		return true
	default:
		return false
	}
}

func looksLikeYAML(content []byte) bool {
	lines := strings.Split(string(content[:min(len(content), 20_000)]), "\n")
	meaningful := 0
	mappings := 0
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		meaningful++
		if looksLikeYAMLMappingLine(trimmed) {
			mappings++
		}
		if meaningful == 100 {
			break
		}
	}
	return meaningful >= 2 && mappings >= 2 && mappings*2 >= meaningful
}

func looksLikeYAMLMappingLine(line string) bool {
	line = strings.TrimSpace(strings.TrimPrefix(line, "- "))
	separator := strings.Index(line, ":")
	if separator <= 0 {
		return false
	}
	key := strings.TrimSpace(line[:separator])
	if key == "" || strings.HasPrefix(key, "http") {
		return false
	}
	return !strings.ContainsAny(key, "{}[],\"'")
}

func looksLikeJSONL(content []byte) bool {
	scanner := bufio.NewScanner(bytes.NewReader(content))
	count := 0
	for scanner.Scan() && count < 20 {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		if !strings.HasPrefix(line, "{") {
			return false
		}
		count++
	}
	return count >= 2
}

func validJSONLSample(content []byte) bool {
	scanner := bufio.NewScanner(bytes.NewReader(content))
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	count := 0
	for scanner.Scan() && count < 100 {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var value map[string]any
		if json.Unmarshal([]byte(line), &value) != nil {
			return false
		}
		count++
	}
	return count > 0 && scanner.Err() == nil
}

func detectDelimiter(content []byte, ext string) rune {
	candidates := []rune{',', '\t'}
	minimumFields := 2
	minimumRecords := 2
	if ext == ".csv" {
		candidates = []rune{','}
		minimumFields = 1
		minimumRecords = 1
	} else if ext == ".tsv" {
		candidates = []rune{'\t'}
		minimumFields = 1
		minimumRecords = 1
	}
	for _, delimiter := range candidates {
		reader := csv.NewReader(bytes.NewReader(content))
		reader.Comma = delimiter
		reader.FieldsPerRecord = -1
		width := 0
		valid := 0
		for valid < 50 {
			record, err := reader.Read()
			if err == io.EOF {
				break
			}
			if err != nil || len(record) < minimumFields || (width > 0 && len(record) != width) {
				valid = 0
				break
			}
			width = len(record)
			valid++
		}
		if valid >= minimumRecords {
			return delimiter
		}
	}
	return 0
}

func parseTOML(content []byte) (any, error) {
	const script = `import json, sys, tomllib
data = tomllib.load(sys.stdin.buffer)
json.dump(data, sys.stdout, ensure_ascii=False, default=str)
`
	command := exec.Command("python3", "-I", "-c", script)
	command.Stdin = bytes.NewReader(content)
	output, err := command.Output()
	if err != nil {
		return nil, fmt.Errorf("TOML 解析失败: %w", err)
	}
	var data any
	if err := json.Unmarshal(output, &data); err != nil {
		return nil, fmt.Errorf("TOML 转换结果无效: %w", err)
	}
	return data, nil
}

func normalizeYAML(value any) any {
	switch typed := value.(type) {
	case map[string]any:
		result := make(map[string]any, len(typed))
		for key, child := range typed {
			result[key] = normalizeYAML(child)
		}
		return result
	case map[any]any:
		result := make(map[string]any, len(typed))
		for key, child := range typed {
			result[fmt.Sprint(key)] = normalizeYAML(child)
		}
		return result
	case []any:
		for index := range typed {
			typed[index] = normalizeYAML(typed[index])
		}
	}
	return value
}

func describeTree(data any) []string {
	result := make([]string, 0, 40)
	var visit func(any, string, int)
	visit = func(value any, path string, depth int) {
		if len(result) >= 40 || depth > 3 {
			return
		}
		switch typed := value.(type) {
		case map[string]any:
			for _, key := range sortedKeys(typed) {
				child := typed[key]
				childPath := key
				if path != "" {
					childPath = path + "." + key
				}
				result = append(result, truncateRunes(childPath, 160)+": "+shape(child))
				visit(child, childPath, depth+1)
				if len(result) >= 40 {
					break
				}
			}
		case []any:
			if len(typed) > 0 {
				visit(typed[0], path+"[0]", depth+1)
			}
		}
	}
	visit(data, "", 0)
	if len(result) == 0 {
		result = append(result, shape(data))
	}
	return result
}

func shape(value any) string {
	switch typed := value.(type) {
	case map[string]any:
		return fmt.Sprintf("object (%d fields)", len(typed))
	case []any:
		return fmt.Sprintf("array (%d items)", len(typed))
	case string:
		return "string"
	case float64, int, int64, json.Number:
		return "number"
	case bool:
		return "boolean"
	case nil:
		return "null"
	default:
		return fmt.Sprintf("%T", value)
	}
}

func boundedJSONSample(data any) string {
	var sample any = data
	switch typed := data.(type) {
	case map[string]any:
		sample = make(map[string]any)
		count := 0
		for _, key := range sortedKeys(typed) {
			value := typed[key]
			if count == 5 {
				break
			}
			sample.(map[string]any)[key] = sampleValue(value)
			count++
		}
	case []any:
		sample = sampleValue(typed)
	}
	encoded, _ := json.MarshalIndent(sample, "", "  ")
	return truncateRunes(string(encoded), maxInspectSampleChars)
}

func sampleValue(value any) any {
	switch typed := value.(type) {
	case []any:
		result := make([]any, 0, min(len(typed), 2)+1)
		for _, child := range typed[:min(len(typed), 2)] {
			result = append(result, sampleValue(child))
		}
		if len(typed) > 2 {
			result = append(result, "...")
		}
		return result
	case map[string]any:
		result := map[string]any{}
		count := 0
		for _, key := range sortedKeys(typed) {
			child := typed[key]
			if count == 5 {
				break
			}
			result[key] = sampleValue(child)
			count++
		}
		return result
	case string:
		return truncateRunes(typed, 80)
	}
	return value
}

func tableSummary(content []byte, doc document) ([]string, int, string) {
	if doc.typ == TypeJSONL {
		return jsonlSummary(content)
	}
	reader := csv.NewReader(bytes.NewReader(content))
	reader.Comma = doc.delimiter
	reader.FieldsPerRecord = -1
	header, err := reader.Read()
	if err != nil {
		return nil, 0, ""
	}
	boundedHeader := limitStrings(header, 40, 160)
	rows := make([]map[string]string, 0, 3)
	count := 0
	for {
		record, err := reader.Read()
		if err != nil {
			break
		}
		count++
		if len(rows) < 3 {
			row := map[string]string{}
			for index, value := range record {
				if index < len(boundedHeader) {
					row[boundedHeader[index]] = truncateRunes(value, 80)
				}
			}
			rows = append(rows, row)
		}
	}
	sample, _ := json.Marshal(rows)
	return boundedHeader, count, truncateRunes(string(sample), maxInspectSampleChars)
}

func jsonlSummary(content []byte) ([]string, int, string) {
	scanner := bufio.NewScanner(bytes.NewReader(content))
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	columns := []string{}
	seen := map[string]bool{}
	rows := make([]map[string]any, 0, 3)
	count := 0
	for scanner.Scan() {
		if strings.TrimSpace(scanner.Text()) == "" {
			continue
		}
		count++
		var row map[string]any
		if json.Unmarshal(scanner.Bytes(), &row) == nil {
			if len(rows) < 3 {
				rows = append(rows, sampleValue(row).(map[string]any))
			}
			for _, key := range sortedKeys(row) {
				if !seen[key] && len(columns) < 40 {
					seen[key] = true
					columns = append(columns, key)
				}
			}
		}
	}
	sample, _ := json.Marshal(rows)
	sort.Strings(columns)
	return limitStrings(columns, 40, 160), count, truncateRunes(string(sample), maxInspectSampleChars)
}

func firstLinesSample(content []byte, count int) string {
	end := 0
	lines := 0
	runes := 0
	truncated := false
	for end < len(content) && lines < count {
		if runes == maxInspectSampleChars {
			truncated = true
			break
		}
		value, size := utf8.DecodeRune(content[end:])
		end += size
		runes++
		if value == '\n' {
			lines++
		}
	}
	sample := strings.TrimSuffix(string(content[:end]), "\n")
	if truncated {
		return sample + "..."
	}
	return sample
}

func normalizeKeywords(values []string) ([]string, error) {
	seen := map[string]bool{}
	result := []string{}
	total := 0
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		result = append(result, value)
		total += utf8.RuneCountInString(value)
	}
	if len(result) == 0 {
		return nil, errors.New("--keywords 至少需要一个非空搜索词")
	}
	if len(result) > maxKeywords {
		return nil, fmt.Errorf("--keywords 最多允许 %d 个搜索词", maxKeywords)
	}
	if total > maxKeywordChars {
		return nil, fmt.Errorf("--keywords 总长度不能超过 %d 个字符", maxKeywordChars)
	}
	return result, nil
}

func searchText(path string, typ Type, content []byte, keywords []string) QueryResult {
	results := make([]KeywordResult, len(keywords))
	for index, keyword := range keywords {
		results[index].Keyword = keyword
		results[index].Matches = []Match{}
	}
	type pendingMatch struct {
		keywordIndex int
		lineStart    int
		lineEnd      int
		text         string
	}
	pending := []pendingMatch{}
	previous := ""
	lineNumber := 0
	scanner := bufio.NewScanner(bytes.NewReader(content))
	scanner.Buffer(make([]byte, 64*1024), maxFileBytes+1)
	for scanner.Scan() {
		lineNumber++
		line := scanner.Text()
		for _, match := range pending {
			item := &results[match.keywordIndex]
			item.Matches = append(item.Matches, Match{
				LineStart: match.lineStart,
				LineEnd:   lineNumber,
				Snippet:   snippet(match.text+"\n"+line, keywords[match.keywordIndex]),
			})
		}
		pending = pending[:0]
		for keywordIndex, keyword := range keywords {
			count := strings.Count(line, keyword)
			if count == 0 {
				continue
			}
			item := &results[keywordIndex]
			item.MatchCount += count
			if len(item.Matches) < maxMatchesPerKeyword {
				text := line
				lineStart := lineNumber
				if lineNumber > 1 {
					text = previous + "\n" + line
					lineStart--
				}
				pending = append(pending, pendingMatch{
					keywordIndex: keywordIndex,
					lineStart:    lineStart,
					lineEnd:      lineNumber,
					text:         text,
				})
			}
		}
		previous = line
	}
	for _, match := range pending {
		item := &results[match.keywordIndex]
		item.Matches = append(item.Matches, Match{
			LineStart: match.lineStart,
			LineEnd:   match.lineEnd,
			Snippet:   snippet(match.text, keywords[match.keywordIndex]),
		})
	}
	return finishKeywordResult(path, typ, results)
}

func searchTree(path string, typ Type, data any, keywords []string) QueryResult {
	results := make([]KeywordResult, len(keywords))
	for index, keyword := range keywords {
		results[index] = KeywordResult{Keyword: keyword, Matches: []Match{}}
	}
	var visit func(any, []any)
	record := func(index int, path []any, kind, value string) {
		item := &results[index]
		item.MatchCount++
		if len(item.Matches) < maxMatchesPerKeyword {
			item.Matches = append(item.Matches, Match{Path: append([]any(nil), path...), Kind: kind, Snippet: snippet(value, keywords[index])})
		}
	}
	visit = func(value any, path []any) {
		switch typed := value.(type) {
		case map[string]any:
			for _, key := range sortedKeys(typed) {
				child := typed[key]
				childPath := append(path, key)
				for index, keyword := range keywords {
					if strings.Contains(key, keyword) {
						record(index, childPath, "key", key)
					}
				}
				visit(child, childPath)
			}
		case []any:
			for index, child := range typed {
				visit(child, append(path, index))
			}
		default:
			rendered, _ := json.Marshal(typed)
			for index, keyword := range keywords {
				if strings.Contains(string(rendered), keyword) {
					record(index, path, "value", string(rendered))
				}
			}
		}
	}
	visit(data, nil)
	return finishKeywordResult(path, typ, results)
}

func finishKeywordResult(path string, typ Type, results []KeywordResult) QueryResult {
	allFound := true
	for index := range results {
		results[index].ReturnedMatches = len(results[index].Matches)
		results[index].Truncated = results[index].MatchCount > results[index].ReturnedMatches
		allFound = allFound && results[index].MatchCount > 0
	}
	return QueryResult{OK: true, Mode: "keywords", FilePath: path, DetectedType: typ, AllFound: allFound, KeywordResults: results}
}

func fitKeywordResponse(result *QueryResult) {
	for {
		encoded, _ := json.Marshal(result)
		if len(encoded) <= maxResponseBytes {
			return
		}
		largest := -1
		for index := range result.KeywordResults {
			if len(result.KeywordResults[index].Matches) > 0 && (largest < 0 || len(result.KeywordResults[index].Matches) > len(result.KeywordResults[largest].Matches)) {
				largest = index
			}
		}
		if largest < 0 {
			return
		}
		item := &result.KeywordResults[largest]
		item.Matches = item.Matches[:len(item.Matches)-1]
		item.ReturnedMatches = len(item.Matches)
		item.Truncated = item.MatchCount > item.ReturnedMatches
	}
}

func runFilter(data any, expression string) (any, int, error) {
	query, err := gojq.Parse(expression)
	if err != nil {
		return nil, 0, fmt.Errorf("JQ 表达式无效: %w", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	outcomeChannel := make(chan filterOutcome, 1)
	go func() {
		value, emissionCount, runErr := collectFilterValues(query, data)
		outcomeChannel <- filterOutcome{value: value, emissionCount: emissionCount, err: runErr}
	}()
	select {
	case outcome := <-outcomeChannel:
		return outcome.value, outcome.emissionCount, outcome.err
	case <-ctx.Done():
		return nil, 0, errors.New("JQ 查询超过 10 秒，已停止返回结果")
	}
}

type filterOutcome struct {
	value         any
	emissionCount int
	err           error
}

func collectFilterValues(query *gojq.Query, data any) (any, int, error) {
	iterator := query.Run(data)
	values := []any{}
	encodedBytes := 2
	for {
		value, ok := iterator.Next()
		if !ok {
			break
		}
		if err, ok := value.(error); ok {
			return nil, 0, fmt.Errorf("JQ 查询失败: %w", err)
		}
		encoded, err := json.Marshal(value)
		if err != nil {
			return nil, 0, fmt.Errorf("序列化 JQ 查询结果: %w", err)
		}
		encodedBytes += len(encoded)
		if len(values) > 0 {
			encodedBytes++
		}
		if encodedBytes > maxMaterializedBytes {
			return nil, 0, errors.New("JQ 输出超过派生结果文件上限（33554432 字节）；请保留原过滤条件，使用字段投影、limit、group_by 或其他聚合方式整体缩小结果，不要按数组索引逐项读取")
		}
		values = append(values, value)
	}
	if len(values) == 1 {
		return values[0], 1, nil
	}
	return values, len(values), nil
}

func queryTypeError(typ Type, used string) error {
	expected := "--keywords"
	if typ.isTree() {
		expected = "--filter"
	} else if typ.isTable() {
		expected = "--sql"
	}
	return fmt.Errorf("检测到文件类型为 %s，不支持 %s；请改用 %s", typ, used, expected)
}

func snippet(text, keyword string) string {
	byteAt := strings.Index(text, keyword)
	window := maxSnippetChars * utf8.UTFMax
	croppedPrefix := false
	croppedSuffix := false
	if byteAt >= 0 && len(text) > 2*window+len(keyword) {
		start := max(0, byteAt-window)
		for start < byteAt && !utf8.RuneStart(text[start]) {
			start++
		}
		end := min(len(text), byteAt+len(keyword)+window)
		for end < len(text) && !utf8.RuneStart(text[end]) {
			end--
		}
		croppedPrefix = start > 0
		croppedSuffix = end < len(text)
		text = text[start:end]
	}
	text = strings.ReplaceAll(strings.ReplaceAll(text, "\r", "\\r"), "\n", "\\n")
	runes := []rune(text)
	if len(runes) <= maxSnippetChars {
		if croppedPrefix {
			text = "..." + text
		}
		if croppedSuffix {
			text += "..."
		}
		return text
	}
	byteAt = strings.Index(text, keyword)
	if byteAt < 0 {
		return string(runes[:maxSnippetChars]) + "..."
	}
	runeAt := utf8.RuneCountInString(text[:byteAt])
	radius := max((maxSnippetChars-utf8.RuneCountInString(keyword))/2, 0)
	start := max(runeAt-radius, 0)
	end := min(len(runes), runeAt+utf8.RuneCountInString(keyword)+radius)
	prefix, suffix := "", ""
	if croppedPrefix || start > 0 {
		prefix = "..."
	}
	if croppedSuffix || end < len(runes) {
		suffix = "..."
	}
	return prefix + string(runes[start:end]) + suffix
}

func truncateRunes(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit]) + "..."
}

func lineCount(content []byte) int {
	if len(content) == 0 {
		return 0
	}
	count := bytes.Count(content, []byte{'\n'})
	if content[len(content)-1] != '\n' {
		count++
	}
	return count
}

func limitStrings(values []string, limit int, maxChars int) []string {
	result := make([]string, min(len(values), limit))
	for index := range result {
		result[index] = truncateRunes(values[index], maxChars)
	}
	return result
}

func sortedKeys(value map[string]any) []string {
	keys := make([]string, 0, len(value))
	for key := range value {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

func shellQuote(value string) string {
	return "'" + strings.ReplaceAll(value, "'", "'\"'\"'") + "'"
}
