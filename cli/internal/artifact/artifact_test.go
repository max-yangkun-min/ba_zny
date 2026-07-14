package artifact

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestInspectLargeJSONReturnsBoundedStructure(t *testing.T) {
	withTempWorkspace(t)
	items := make([]map[string]any, 300)
	for i := range items {
		items[i] = map[string]any{"id": i, "city": "杭州", "payload": strings.Repeat("x", 30)}
	}
	items[len(items)-1]["tail_marker"] = "secret-tail-only"
	writeJSONFile(t, "users.json", map[string]any{"users": items, "metadata": map[string]any{"version": 1}})

	summary, err := Inspect("users.json")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeJSON {
		t.Fatalf("detected type = %q, want json", summary.DetectedType)
	}
	if summary.TotalChars < 8_000 || summary.TotalLines == 0 {
		t.Fatalf("unexpected size: %+v", summary)
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) > maxResponseBytes {
		t.Fatalf("summary has %d bytes, want <= %d", len(encoded), maxResponseBytes)
	}
	if strings.Contains(string(encoded), "secret-tail-only") {
		t.Fatal("summary leaked a value from the end of the document")
	}
	if !strings.Contains(summary.Guidance, "blade file query") {
		t.Fatalf("guidance = %q", summary.Guidance)
	}
}

func TestInspectCSVWithLongHeadersStaysBounded(t *testing.T) {
	withTempWorkspace(t)
	headers := make([]string, 40)
	values := make([]string, 40)
	for index := range headers {
		headers[index] = strings.Repeat("问卷题", 400) + string(rune('A'+index))
		values[index] = "answer"
	}
	content := strings.Join(headers, ",") + "\n" + strings.Join(values, ",") + "\n"
	if err := os.WriteFile("survey.csv", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("survey.csv")
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(summary)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) > maxResponseBytes {
		t.Fatalf("summary has %d bytes, want <= %d", len(encoded), maxResponseBytes)
	}
	for _, column := range summary.Columns {
		if len([]rune(column)) > 163 {
			t.Fatalf("column has %d characters, want <= 163", len([]rune(column)))
		}
	}
}

func TestCSVSummaryBoundsHeadersBeforeMarshaling(t *testing.T) {
	header := strings.Repeat("问卷题", 20_000)
	content := []byte(header + "\nanswer\n")
	columns, rowCount, sample := tableSummary(content, document{typ: TypeCSV, delimiter: ','})
	if rowCount != 1 || len(columns) != 1 {
		t.Fatalf("unexpected table summary: columns=%d rows=%d", len(columns), rowCount)
	}
	var rows []map[string]string
	if err := json.Unmarshal([]byte(sample), &rows); err != nil {
		t.Fatalf("sample should be valid bounded JSON: %v", err)
	}
	for key := range rows[0] {
		if len([]rune(key)) > 163 {
			t.Fatalf("sample header has %d characters, want <= 163", len([]rune(key)))
		}
	}
}

func TestFirstLinesSampleStopsAtSampleBudget(t *testing.T) {
	content := []byte(strings.Repeat("日", 100_000) + "\ntail")
	sample := firstLinesSample(content, 8)
	if len([]rune(sample)) > maxInspectSampleChars+3 {
		t.Fatalf("sample has %d characters", len([]rune(sample)))
	}
	if strings.Contains(sample, "tail") || !strings.HasSuffix(sample, "...") {
		t.Fatalf("unexpected sample suffix: %q", sample[len(sample)-20:])
	}
}

func TestSnippetClipsHugeLineAroundKeyword(t *testing.T) {
	text := strings.Repeat("前", 1_000_000) + "TARGET" + strings.Repeat("后", 1_000_000)
	result := snippet(text, "TARGET")
	if !strings.Contains(result, "TARGET") || len([]rune(result)) > maxSnippetChars+6 {
		t.Fatalf("unexpected bounded snippet: length=%d", len([]rune(result)))
	}
	if !strings.HasPrefix(result, "...") || !strings.HasSuffix(result, "...") {
		t.Fatal("snippet should indicate both clipped sides")
	}
}

func TestInspectJSONLIncludesColumnsAfterSampleRows(t *testing.T) {
	withTempWorkspace(t)
	content := strings.Join([]string{
		`{"id":1,"message":"started"}`,
		`{"id":2,"message":"running"}`,
		`{"id":3,"message":"finished"}`,
		`{"id":4,"error_code":"E_TIMEOUT"}`,
	}, "\n")
	if err := os.WriteFile("events.jsonl", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("events.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	if !contains(summary.Columns, "error_code") {
		t.Fatalf("columns = %#v, want error_code from a later row", summary.Columns)
	}
}

func TestJSONLSummaryBoundsRowsBeforeMarshaling(t *testing.T) {
	content := []byte(`{"id":1,"payload":"` + strings.Repeat("x", 100_000) + `"}`)
	_, rowCount, sample := jsonlSummary(content)
	if rowCount != 1 {
		t.Fatalf("row count = %d, want 1", rowCount)
	}
	var rows []map[string]any
	if err := json.Unmarshal([]byte(sample), &rows); err != nil {
		t.Fatalf("sample should be valid bounded JSON: %v", err)
	}
	payload, _ := rows[0]["payload"].(string)
	if len([]rune(payload)) > 83 {
		t.Fatalf("sampled payload has %d characters, want <= 83", len([]rune(payload)))
	}
}

func TestJSONLSummaryCapsColumnsDeterministically(t *testing.T) {
	row := map[string]any{}
	for index := 59; index >= 0; index-- {
		row[fmt.Sprintf("field_%02d", index)] = index
	}
	content, err := json.Marshal(row)
	if err != nil {
		t.Fatal(err)
	}
	columns, _, _ := jsonlSummary(content)
	if len(columns) != 40 || columns[0] != "field_00" || columns[39] != "field_39" {
		t.Fatalf("unexpected deterministic columns: %#v", columns)
	}
}

func TestInspectSingleRecordJSONLUsesTableType(t *testing.T) {
	withTempWorkspace(t)
	if err := os.WriteFile("event.jsonl", []byte(`{"id":1,"message":"started"}`), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("event.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeJSONL {
		t.Fatalf("detected type = %q, want jsonl", summary.DetectedType)
	}
	if !contains(summary.Columns, "id") || !strings.Contains(summary.Guidance, "--sql") {
		t.Fatalf("unexpected JSONL summary: %+v", summary)
	}
}

func TestInspectSingleColumnCSVUsesTableType(t *testing.T) {
	withTempWorkspace(t)
	if err := os.WriteFile("emails.csv", []byte("email\na@example.com\nb@example.com\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("emails.csv")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeCSV || summary.RowCount != 2 {
		t.Fatalf("unexpected CSV summary: %+v", summary)
	}
	if !contains(summary.Columns, "email") || !strings.Contains(summary.Guidance, "--sql") {
		t.Fatalf("unexpected CSV structure: %+v", summary)
	}
}

func TestInspectTimestampCSVDoesNotUseYAMLHeuristic(t *testing.T) {
	withTempWorkspace(t)
	content := "timestamp,level\n2026-07-14T08:40:01,ERROR\n2026-07-14T08:40:02,INFO\n"
	if err := os.WriteFile("events.csv", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("events.csv")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeCSV || !strings.Contains(summary.Guidance, "--sql") {
		t.Fatalf("unexpected timestamp CSV summary: %+v", summary)
	}
}

func TestInspectHeaderOnlyCSVUsesTableType(t *testing.T) {
	withTempWorkspace(t)
	if err := os.WriteFile("empty.csv", []byte("id,email\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("empty.csv")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeCSV || summary.RowCount != 0 {
		t.Fatalf("unexpected CSV summary: %+v", summary)
	}
	if !contains(summary.Columns, "id") || !contains(summary.Columns, "email") {
		t.Fatalf("columns = %#v, want header fields", summary.Columns)
	}
}

func TestSampleValueRecursivelyBoundsShortArrays(t *testing.T) {
	value := []any{map[string]any{"payload": strings.Repeat("x", 100_000)}}
	sample := sampleValue(value)
	encoded, err := json.Marshal(sample)
	if err != nil {
		t.Fatal(err)
	}
	if len(encoded) > 1_000 {
		t.Fatalf("sample has %d bytes, want a recursively bounded value", len(encoded))
	}
}

func TestJSONWithUTF8BOMSupportsFilter(t *testing.T) {
	withTempWorkspace(t)
	content := append([]byte{0xef, 0xbb, 0xbf}, []byte(`{"service":{"name":"blade"}}`)...)
	if err := os.WriteFile("config.json", content, 0o644); err != nil {
		t.Fatal(err)
	}

	summary, err := Inspect("config.json")
	if err != nil {
		t.Fatal(err)
	}
	if summary.DetectedType != TypeJSON {
		t.Fatalf("detected type = %q, want json", summary.DetectedType)
	}
	result, err := Query("config.json", QueryOptions{Filter: ".service.name"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Result != "blade" {
		t.Fatalf("result = %#v, want blade", result.Result)
	}
}

func TestQueryKeywordsReturnsCountsAndBoundedMatches(t *testing.T) {
	withTempWorkspace(t)
	var lines []string
	for i := 0; i < 80; i++ {
		lines = append(lines, "INFO ok", "ERROR connection timeout")
	}
	if err := os.WriteFile("service.log", []byte(strings.Join(lines, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("service.log", QueryOptions{Keywords: []string{"ERROR", "FATAL"}})
	if err != nil {
		t.Fatal(err)
	}
	if !result.OK || result.Mode != "keywords" || result.DetectedType != TypeText {
		t.Fatalf("unexpected result: %+v", result)
	}
	if len(result.KeywordResults) != 2 {
		t.Fatalf("keyword results = %#v", result.KeywordResults)
	}
	if result.KeywordResults[0].MatchCount != 80 || result.KeywordResults[0].ReturnedMatches > maxMatchesPerKeyword {
		t.Fatalf("ERROR result = %+v", result.KeywordResults[0])
	}
	if result.KeywordResults[1].MatchCount != 0 {
		t.Fatalf("FATAL result = %+v", result.KeywordResults[1])
	}
}

func TestSearchTextKeepsNeighborLinesWithoutSplittingWholeFile(t *testing.T) {
	content := []byte("before\nERROR target\nafter\nrest\n")
	result := searchText("service.log", TypeText, content, []string{"ERROR"})
	match := result.KeywordResults[0].Matches[0]
	if match.LineStart != 1 || match.LineEnd != 3 {
		t.Fatalf("unexpected match range: %+v", match)
	}
	if !strings.Contains(match.Snippet, `before\nERROR target\nafter`) {
		t.Fatalf("unexpected snippet: %q", match.Snippet)
	}
}

func TestDuckDBWorkerUsesValidatedLazyViewWithAllowedPath(t *testing.T) {
	validateAt := strings.Index(duckDBWorker, "statements = db.extract_statements(sql)")
	viewAt := strings.Index(duckDBWorker, "CREATE VIEW data")
	if validateAt < 0 || viewAt < 0 || validateAt > viewAt {
		t.Fatal("SQL must be validated before the data view is created")
	}
	if strings.Contains(duckDBWorker, "CREATE TABLE data") {
		t.Fatal("SQL worker should not materialize the whole input table")
	}
	if !strings.Contains(duckDBWorker, "SET allowed_paths") || !strings.Contains(duckDBWorker, "SET enable_external_access = false") {
		t.Fatal("lazy input view must retain the external access allowlist")
	}
}

func TestQueryKeywordsFallsBackToTextForMalformedYAML(t *testing.T) {
	withTempWorkspace(t)
	content := "service:\n  ports: [80,\n  marker: target-token\n"
	if err := os.WriteFile("broken.yaml", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("broken.yaml", QueryOptions{Keywords: []string{"target-token"}})
	if err != nil {
		t.Fatal(err)
	}
	if result.DetectedType != TypeText || len(result.KeywordResults) != 1 {
		t.Fatalf("unexpected keyword result: %+v", result)
	}
	if result.KeywordResults[0].MatchCount != 1 {
		t.Fatalf("keyword result = %+v", result.KeywordResults[0])
	}
}

func TestTimestampedLogIsNotMisdetectedAsYAML(t *testing.T) {
	withTempWorkspace(t)
	content := strings.Join([]string{
		"2026-07-14T08:40:01 INFO request completed",
		"2026-07-14T08:40:02 ERROR payment gateway ETIMEDOUT",
		"2026-07-14T08:40:03 INFO request completed",
	}, "\n")
	if err := os.WriteFile("service.log", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("service.log", QueryOptions{Keywords: []string{"ERROR", "ETIMEDOUT"}})
	if err != nil {
		t.Fatal(err)
	}
	if result.DetectedType != TypeText {
		t.Fatalf("detected type = %q, want text", result.DetectedType)
	}
	for _, item := range result.KeywordResults {
		if item.MatchCount != 1 || len(item.Matches) != 1 || item.Matches[0].LineStart != 1 || item.Matches[0].LineEnd != 3 {
			t.Fatalf("unexpected keyword result: %+v", item)
		}
	}
}

func TestQueryJSONWithFilter(t *testing.T) {
	withTempWorkspace(t)
	writeJSONFile(t, "users.json", map[string]any{"users": []any{map[string]any{"name": "Ada"}}})

	result, err := Query("users.json", QueryOptions{Filter: ".users[0].name"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Result != "Ada" {
		t.Fatalf("result = %#v, want Ada", result.Result)
	}
}

func TestLargeFilterResultIsMaterializedAndCanBeProjected(t *testing.T) {
	workspace := withTempWorkspace(t)
	airports := []any{
		map[string]any{"name": "机场-0", "runway_length_m": 2500, "details": strings.Repeat("宽字段", 800)},
		map[string]any{"name": "机场-1", "runway_length_m": 3100, "details": strings.Repeat("宽字段", 800)},
		map[string]any{"name": "机场-2", "runway_length_m": 2200, "details": strings.Repeat("宽字段", 800)},
	}
	writeJSONFile(t, "airports.json", map[string]any{"airports": airports})

	result, err := Query("airports.json", QueryOptions{Filter: "[.airports[] | select(.runway_length_m > 2000)]"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || result.EmissionCount != 1 || result.ItemCount != 3 {
		t.Fatalf("unexpected materialized result: %+v", result)
	}
	if result.Truncated || !strings.Contains(result.RetryHint, "不要按 [0]、[1]") {
		t.Fatalf("unexpected result guidance: %+v", result)
	}
	if _, err := os.Stat(filepath.Join(workspace, result.ResultFile)); err != nil {
		t.Fatalf("materialized result does not exist: %v", err)
	}

	projected, err := Query(result.ResultFile, QueryOptions{Filter: "map({name, runway_length_m})"})
	if err != nil {
		t.Fatal(err)
	}
	if projected.Inline == nil || !*projected.Inline || projected.ItemCount != 3 {
		t.Fatalf("unexpected projected result: %+v", projected)
	}
	want := []any{
		map[string]any{"name": "机场-0", "runway_length_m": float64(2500)},
		map[string]any{"name": "机场-1", "runway_length_m": float64(3100)},
		map[string]any{"name": "机场-2", "runway_length_m": float64(2200)},
	}
	if !reflect.DeepEqual(projected.Result, want) {
		t.Fatalf("projected result = %#v, want %#v", projected.Result, want)
	}
}

func TestFilterNullCountsAsOneEmission(t *testing.T) {
	withTempWorkspace(t)
	writeJSONFile(t, "value.json", map[string]any{"value": nil})
	result, err := Query("value.json", QueryOptions{Filter: ".value"})
	if err != nil {
		t.Fatal(err)
	}
	if result.EmissionCount != 1 || result.ItemCount != 1 {
		t.Fatalf("unexpected null counts: %+v", result)
	}
}

func TestMaterializedResultRejectsEscapingResultDirectory(t *testing.T) {
	workspace := withTempWorkspace(t)
	outside := t.TempDir()
	if err := os.Mkdir(filepath.Join(workspace, "data"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outside, filepath.Join(workspace, "data", "query_results")); err != nil {
		t.Fatal(err)
	}
	writeJSONFile(t, "large.json", map[string]any{"items": []any{strings.Repeat("x", 8_000)}})
	_, err := Query("large.json", QueryOptions{Filter: ".items"})
	if err == nil || !strings.Contains(err.Error(), "超出当前工作区") {
		t.Fatalf("escaping result directory error = %v", err)
	}
	entries, readErr := os.ReadDir(outside)
	if readErr != nil {
		t.Fatal(readErr)
	}
	if len(entries) != 0 {
		t.Fatalf("wrote materialized result outside workspace: %v", entries)
	}
}

func TestMaterializedResultDoesNotCreateDirectoryThroughEscapingDataSymlink(t *testing.T) {
	workspace := withTempWorkspace(t)
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(workspace, "data")); err != nil {
		t.Fatal(err)
	}
	writeJSONFile(t, "large.json", map[string]any{"items": []any{strings.Repeat("x", 8_000)}})
	_, err := Query("large.json", QueryOptions{Filter: ".items"})
	if err == nil || !strings.Contains(err.Error(), "超出当前工作区") {
		t.Fatalf("escaping data directory error = %v", err)
	}
	if _, statErr := os.Stat(filepath.Join(outside, "query_results")); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("created query_results outside workspace: %v", statErr)
	}
}

func TestMaterializedFilterEnvelopeStaysBoundedWithWideFieldNames(t *testing.T) {
	withTempWorkspace(t)
	item := map[string]any{}
	for index := 0; index < 60; index++ {
		item[fmt.Sprintf("%s-%02d", strings.Repeat("超长字段", 80), index)] = strings.Repeat("值", 200)
	}
	writeJSONFile(t, "wide-fields.json", []any{item})
	result, err := Query("wide-fields.json", QueryOptions{Filter: "."})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || len(encoded) > maxResponseBytes {
		t.Fatalf("materialized envelope has %d bytes: %+v", len(encoded), result)
	}
}

func TestQueryYAMLWithFilter(t *testing.T) {
	withTempWorkspace(t)
	content := "service:\n  name: blade\n  retries: 3\n"
	if err := os.WriteFile("config.yaml", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("config.yaml", QueryOptions{Filter: ".service.name"})
	if err != nil {
		t.Fatal(err)
	}
	if result.DetectedType != TypeYAML || result.Result != "blade" {
		t.Fatalf("unexpected YAML result: %+v", result)
	}
}

func TestQueryTOMLWithFilter(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import tomllib").Run(); err != nil {
		t.Skip("python3 with tomllib is not installed in this test environment")
	}
	withTempWorkspace(t)
	content := append([]byte{0xef, 0xbb, 0xbf}, []byte("[service]\nname = \"blade\"\nretries = 3\n")...)
	if err := os.WriteFile("config.toml", content, 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("config.toml", QueryOptions{Filter: ".service.retries"})
	if err != nil {
		t.Fatal(err)
	}
	if result.DetectedType != TypeTOML || result.Result != float64(3) {
		t.Fatalf("unexpected TOML result: %+v", result)
	}
}

func TestQueryRejectsAmbiguousMode(t *testing.T) {
	withTempWorkspace(t)
	if err := os.WriteFile("data.json", []byte(`{"ok":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	_, err := Query("data.json", QueryOptions{Keywords: []string{"ok"}, Filter: ".ok"})
	if err == nil || !strings.Contains(err.Error(), "只能选择一种") {
		t.Fatalf("error = %v", err)
	}
}

func TestInspectRejectsPathEscapeAndSymlinkEscape(t *testing.T) {
	workspace := withTempWorkspace(t)
	outside := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outside, []byte("private"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := Inspect("../outside.txt"); err == nil {
		t.Fatal("expected parent traversal to fail")
	}
	if err := os.Symlink(outside, filepath.Join(workspace, "link.txt")); err != nil {
		t.Fatal(err)
	}
	if _, err := Inspect("link.txt"); err == nil {
		t.Fatal("expected escaping symlink to fail")
	}
}

func TestQueryCSVWithReadOnlySQL(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import duckdb").Run(); err != nil {
		t.Skip("duckdb is not installed in this test environment")
	}
	withTempWorkspace(t)
	content := "region,amount\n华东,10\n华北,20\n华东,30\n"
	if err := os.WriteFile("sales.csv", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := Query("sales.csv", QueryOptions{SQL: "SELECT region, SUM(amount) AS total FROM data GROUP BY region ORDER BY region"})
	if err != nil {
		t.Fatal(err)
	}
	if !result.OK || result.Mode != "sql" || len(result.Rows) != 2 {
		t.Fatalf("unexpected SQL result: %+v", result)
	}
	if _, err := Query("sales.csv", QueryOptions{SQL: "DELETE FROM data"}); err == nil {
		t.Fatal("expected write SQL to fail")
	}
	wide, err := Query(
		"sales.csv",
		QueryOptions{SQL: "SELECT repeat('x', 7200) AS payload FROM data LIMIT 1"},
	)
	if err != nil {
		t.Fatal(err)
	}
	if wide.Inline == nil || *wide.Inline || wide.ResultFile == "" || wide.ItemCount != 1 || wide.Truncated {
		t.Fatalf("oversized SQL should be materialized: %+v", wide)
	}

	jsonl := "{\"region\":\"华东\",\"amount\":10}\n{\"region\":\"华东\",\"amount\":30}\n"
	if err := os.WriteFile("sales.jsonl", []byte(jsonl), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err = Query("sales.jsonl", QueryOptions{SQL: "SELECT SUM(amount) AS total FROM data"})
	if err != nil {
		t.Fatal(err)
	}
	if result.DetectedType != TypeJSONL || len(result.Rows) != 1 || result.Rows[0]["total"] != float64(40) {
		t.Fatalf("unexpected JSONL SQL result: %+v", result)
	}
}

func TestWideSQLResultIsFullyMaterializedAndQueryable(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import duckdb").Run(); err != nil {
		t.Skip("duckdb is not installed in this test environment")
	}
	workspace := withTempWorkspace(t)
	wideValue := strings.Repeat("宽字段", 100)
	var rows []string
	for index := 0; index < 150; index++ {
		rows = append(rows, fmt.Sprintf("%d,%q", index, wideValue))
	}
	if err := os.WriteFile("wide.csv", []byte("id,details\n"+strings.Join(rows, "\n")), 0o644); err != nil {
		t.Fatal(err)
	}

	result, err := Query("wide.csv", QueryOptions{SQL: "SELECT * FROM data ORDER BY id"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || result.ItemCount != 150 || result.Truncated {
		t.Fatalf("unexpected SQL materialization: %+v", result)
	}
	content, err := os.ReadFile(filepath.Join(workspace, result.ResultFile))
	if err != nil {
		t.Fatal(err)
	}
	if len(strings.Split(strings.TrimSpace(string(content)), "\n")) != 150 {
		t.Fatalf("materialized SQL rows were truncated")
	}
	projected, err := Query(result.ResultFile, QueryOptions{SQL: "SELECT id FROM data ORDER BY id"})
	if err != nil {
		t.Fatal(err)
	}
	if projected.ItemCount != 150 {
		t.Fatalf("projected row count = %d, want 150", projected.ItemCount)
	}
}

func TestMaterializedSQLFinalEnvelopeStaysWithinResponseBudget(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import duckdb").Run(); err != nil {
		t.Skip("duckdb is not installed in this test environment")
	}
	withTempWorkspace(t)
	if err := os.WriteFile("source.csv", []byte("id\n1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	columns := []string{"repeat('x', 7200) AS payload"}
	for index := 0; index < 40; index++ {
		columns = append(columns, fmt.Sprintf("%d AS \"%s-%02d\"", index, strings.Repeat("wide_column", 10), index))
	}
	result, err := Query("source.csv", QueryOptions{SQL: "SELECT " + strings.Join(columns, ", ") + " FROM data LIMIT 1"})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || len(encoded) > maxResponseBytes {
		t.Fatalf("materialized SQL envelope has %d bytes: %+v", len(encoded), result)
	}
}

func TestInlineSQLThatExpandsDuringGoEncodingIsMaterialized(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import duckdb").Run(); err != nil {
		t.Skip("duckdb is not installed in this test environment")
	}
	withTempWorkspace(t)
	if err := os.WriteFile("source.csv", []byte("id\n1\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := Query("source.csv", QueryOptions{SQL: "SELECT repeat('&', 1200) AS payload FROM data LIMIT 1"})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || result.ResultFile == "" || len(encoded) > maxResponseBytes {
		t.Fatalf("Go-expanded SQL response was not materialized (%d bytes): %+v", len(encoded), result)
	}
}

func TestZeroRowWideSQLReturnsBoundedMaterializedEnvelope(t *testing.T) {
	if err := exec.Command("python3", "-I", "-c", "import duckdb").Run(); err != nil {
		t.Skip("duckdb is not installed in this test environment")
	}
	workspace := withTempWorkspace(t)
	headers := make([]string, 80)
	values := make([]string, 80)
	for index := range headers {
		headers[index] = fmt.Sprintf("%s_%02d", strings.Repeat("wide_header", 10), index)
		values[index] = "value"
	}
	content := strings.Join(headers, ",") + "\n" + strings.Join(values, ",") + "\n"
	if err := os.WriteFile("wide.csv", []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := Query("wide.csv", QueryOptions{SQL: "SELECT * FROM data WHERE false"})
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(result)
	if err != nil {
		t.Fatal(err)
	}
	if result.Inline == nil || *result.Inline || result.ItemCount != 0 || len(encoded) > maxResponseBytes {
		t.Fatalf("zero-row SQL envelope has %d bytes: %+v", len(encoded), result)
	}
	saved, err := os.ReadFile(filepath.Join(workspace, result.ResultFile))
	if err != nil {
		t.Fatal(err)
	}
	if len(saved) != 0 {
		t.Fatalf("zero-row result file is not empty: %q", saved)
	}
}

func withTempWorkspace(t *testing.T) string {
	t.Helper()
	old, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	workspace := t.TempDir()
	if err := os.Chdir(workspace); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Chdir(old); err != nil {
			t.Errorf("restore cwd: %v", err)
		}
	})
	return workspace
}

func writeJSONFile(t *testing.T, name string, value any) {
	t.Helper()
	content, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(name, content, 0o644); err != nil {
		t.Fatal(err)
	}
}

func contains(values []string, target string) bool {
	for _, value := range values {
		if value == target {
			return true
		}
	}
	return false
}
