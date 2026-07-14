package artifact

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"
	"unicode/utf8"
)

const duckDBWorker = `
import json, os, pathlib, resource, sys

try:
    import fcntl
except ImportError:
    fcntl = None

MAX_INLINE_BYTES = 6000
MAX_MATERIALIZED_BYTES = 32 * 1024 * 1024
MAX_COLUMNS = 40
MAX_COLUMN_CHARS = 120
MAX_PREVIEW_CHARS = 1200

def fail(code, message):
    print(json.dumps({"ok": False, "error_code": code, "error": message}, ensure_ascii=False))
    raise SystemExit(0)

def sql_string(value):
    return "'" + str(value).replace("'", "''") + "'"

try:
    resource.setrlimit(resource.RLIMIT_CPU, (10, 11))
    resource.setrlimit(resource.RLIMIT_AS, (1024 * 1024 * 1024, 1024 * 1024 * 1024))
    resource.setrlimit(resource.RLIMIT_FSIZE, (256 * 1024 * 1024, 256 * 1024 * 1024))
except (ValueError, OSError):
    pass

try:
    import duckdb
except Exception as exc:
    fail("DUCKDB_NOT_AVAILABLE", f"DuckDB 不可用: {exc}")

try:
    request = json.load(sys.stdin)
    path = pathlib.Path(request["path"]).resolve(strict=True)
    kind = request["type"]
    sql = request["sql"].strip()
    temp_dir = pathlib.Path.cwd() / "tmp"
    temp_dir.mkdir(exist_ok=True)
    lock_file = open("/tmp/blade-duckdb.lock", "w", encoding="utf-8")
    if fcntl is not None:
        fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
    db = duckdb.connect(":memory:", config={
        "threads": "1",
        "memory_limit": "192MB",
        "max_temp_directory_size": "256MB",
        "temp_directory": str(temp_dir),
    })
    db.execute("SET autoinstall_known_extensions = false")
    db.execute("SET autoload_known_extensions = false")
    db.execute("SET allow_community_extensions = false")
    statements = db.extract_statements(sql)
    if len(statements) != 1 or statements[0].type != duckdb.StatementType.SELECT:
        fail("SQL_READ_ONLY", "只允许执行一条 SELECT 或 WITH 查询")
    db.execute("SET allowed_paths = [" + sql_string(path) + "]")
    if kind in ("csv", "tsv"):
        delimiter = "\\t" if kind == "tsv" else ","
        db.execute(
            "CREATE VIEW data AS SELECT * FROM read_csv("
            + sql_string(path)
            + ", header = true, auto_detect = true, delim = "
            + sql_string(delimiter)
            + ")"
        )
    elif kind == "jsonl":
        db.execute(
            "CREATE VIEW data AS SELECT * FROM read_json("
            + sql_string(path)
            + ", format = 'newline_delimited', union_by_name = true)"
        )
    else:
        fail("INVALID_TABLE", f"不支持的表格类型: {kind}")
    db.execute("SET enable_external_access = false")
    db.execute("SET lock_configuration = true")
    result_path = pathlib.Path(request["result_path"])
    cursor = db.execute(sql)
    columns = [item[0] for item in (cursor.description or [])]
    item_count = 0
    output_bytes = 0
    output_chars = 0
    preview_parts = []
    inline_rows = []
    with result_path.open("w", encoding="utf-8") as result_file:
        while True:
            fetched = cursor.fetchmany(1000)
            if not fetched:
                break
            for values in fetched:
                row = dict(zip(columns, values))
                row_text = json.dumps(row, ensure_ascii=False, default=str)
                row_bytes = len(row_text.encode("utf-8")) + (1 if item_count else 0)
                output_bytes += row_bytes
                output_chars += len(row_text) + (1 if item_count else 0)
                if output_bytes > MAX_MATERIALIZED_BYTES:
                    fail("OUTPUT_TOO_LARGE", "SQL 输出超过派生结果文件上限（33554432 字节）；请保留原过滤条件并整体减少返回列或记录数，不要逐行读取")
                if item_count:
                    result_file.write("\n")
                result_file.write(row_text)
                if len("[" + ",".join(preview_parts) + "]") <= MAX_PREVIEW_CHARS:
                    preview_parts.append(row_text)
                if inline_rows is not None:
                    inline_rows.append(row)
                item_count += 1
                if inline_rows is not None:
                    inline = {
                        "ok": True,
                        "mode": "sql",
                        "inline": True,
                        "columns": columns,
                        "returned_rows": item_count,
                        "item_count": item_count,
                        "truncated": False,
                        "rows": inline_rows,
                    }
                    if len(json.dumps(inline, ensure_ascii=False, default=str).encode("utf-8")) > MAX_INLINE_BYTES:
                        inline_rows = None
    if inline_rows is not None:
        inline_response = {
            "ok": True,
            "mode": "sql",
            "inline": True,
            "columns": columns,
            "returned_rows": item_count,
            "item_count": item_count,
            "truncated": False,
            "rows": inline_rows,
        }
        if len(json.dumps(inline_response, ensure_ascii=False, default=str).encode("utf-8")) <= MAX_INLINE_BYTES:
            print(json.dumps(inline_response, ensure_ascii=False, default=str))
            raise SystemExit(0)
    shown_columns = [str(column)[:MAX_COLUMN_CHARS] for column in columns[:MAX_COLUMNS]]
    envelope = {
        "ok": True,
        "mode": "sql",
        "inline": False,
        "columns": shown_columns,
        "columns_truncated": len(columns) > len(shown_columns) or any(len(str(column)) > MAX_COLUMN_CHARS for column in columns[:MAX_COLUMNS]),
        "returned_rows": item_count,
        "item_count": item_count,
        "truncated": False,
        "output_chars": output_chars,
        "preview": ("[" + ",".join(preview_parts) + "]")[:MAX_PREVIEW_CHARS],
        "materialized": True,
        "retry_hint": "完整的已返回行已保存为 JSONL。请对 result_file 使用一条 SQL 一次性选择回答问题所需列；不要逐行读取",
    }
    while len(json.dumps(envelope, ensure_ascii=False, default=str).encode("utf-8")) > 7500:
        if len(envelope["preview"]) > 100:
            envelope["preview"] = envelope["preview"][:len(envelope["preview"]) // 2]
        elif envelope["columns"]:
            envelope["columns"].pop()
            envelope["columns_truncated"] = True
        else:
            break
    print(json.dumps(envelope, ensure_ascii=False, default=str))
except SystemExit:
    raise
except Exception as exc:
    fail("DUCKDB_QUERY_FAILED", f"DuckDB 查询失败: {exc}")
finally:
    try:
        db.close()
    except Exception:
        pass
    try:
        lock_file.close()
    except Exception:
        pass
`

type sqlWorkerResult struct {
	OK           bool             `json:"ok"`
	Mode         string           `json:"mode"`
	ErrorCode    string           `json:"error_code"`
	Error        string           `json:"error"`
	Inline       bool             `json:"inline"`
	Columns      []string         `json:"columns"`
	ReturnedRows int              `json:"returned_rows"`
	ItemCount    int              `json:"item_count"`
	Truncated    bool             `json:"truncated"`
	Rows         []map[string]any `json:"rows"`
	ColumnsCut   bool             `json:"columns_truncated"`
	OutputChars  int              `json:"output_chars"`
	Preview      string           `json:"preview"`
	Materialized bool             `json:"materialized"`
	RetryHint    string           `json:"retry_hint"`
}

func runSQL(target, display string, typ Type, query string) (QueryResult, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return QueryResult{}, errors.New("--sql 不能为空")
	}
	if len(query) > 8_000 {
		return QueryResult{}, errors.New("--sql 不能超过 8000 个字符")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	temp, err := os.MkdirTemp("", "blade-duckdb-")
	if err != nil {
		return QueryResult{}, err
	}
	defer os.RemoveAll(temp)
	resultPath := temp + string(os.PathSeparator) + "query-result.jsonl"
	request, _ := json.Marshal(map[string]string{"path": target, "type": string(typ), "sql": query, "result_path": resultPath})
	cmd := exec.CommandContext(ctx, "python3", "-I", "-c", duckDBWorker)
	cmd.Dir = temp
	cmd.Env = []string{
		"HOME=" + temp,
		"LANG=C.UTF-8",
		"LC_ALL=C.UTF-8",
		"PATH=" + os.Getenv("PATH"),
		"OPENBLAS_NUM_THREADS=1",
		"OMP_NUM_THREADS=1",
		"MKL_NUM_THREADS=1",
		"NUMEXPR_NUM_THREADS=1",
	}
	cmd.Stdin = bytes.NewReader(request)
	stdout := &limitedBuffer{limit: 8_000}
	stderr := &limitedBuffer{limit: 2_000}
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() == context.DeadlineExceeded {
			return QueryResult{}, errors.New("SQL 执行超过 10 秒，已终止")
		}
		if stdout.exceeded || stderr.exceeded {
			return QueryResult{}, errors.New("SQL 输出超过上下文安全限制")
		}
		return QueryResult{}, fmt.Errorf("SQL 查询进程失败: %v: %s", err, strings.TrimSpace(stderr.String()))
	}
	var worker sqlWorkerResult
	if err := json.Unmarshal(stdout.Bytes(), &worker); err != nil {
		return QueryResult{}, fmt.Errorf("解析 SQL 查询结果: %w", err)
	}
	if !worker.OK {
		return QueryResult{}, fmt.Errorf("%s: %s", worker.ErrorCode, worker.Error)
	}
	inline := worker.Inline
	response := QueryResult{
		OK:           true,
		Mode:         "sql",
		FilePath:     display,
		DetectedType: typ,
		Inline:       &inline,
		Columns:      worker.Columns,
		ReturnedRows: worker.ReturnedRows,
		ItemCount:    worker.ItemCount,
		Truncated:    worker.Truncated,
		Rows:         worker.Rows,
		ColumnsCut:   worker.ColumnsCut,
		OutputChars:  worker.OutputChars,
		Preview:      worker.Preview,
		RetryHint:    worker.RetryHint,
	}
	materialize := worker.Materialized
	if encoded, _ := json.Marshal(response); len(encoded) > maxResponseBytes {
		materialize = true
	}
	if materialize {
		content, err := os.ReadFile(resultPath)
		if err != nil {
			return QueryResult{}, fmt.Errorf("读取 SQL 派生结果: %w", err)
		}
		resultFile, err := saveQueryResult(content, "sql", display, ".jsonl")
		if err != nil {
			return QueryResult{}, err
		}
		inline = false
		response.Inline = &inline
		response.Rows = nil
		response.ResultFile = resultFile
		if response.OutputChars == 0 {
			response.OutputChars = utf8.RuneCount(content)
		}
		if response.Preview == "" {
			preview := "[" + strings.ReplaceAll(string(content), "\n", ",") + "]"
			response.Preview = truncateRunes(preview, maxPreviewChars)
		}
		if response.RetryHint == "" {
			response.RetryHint = "完整的已返回行已保存为 JSONL。请对 result_file 使用一条 SQL 一次性选择回答问题所需列；不要逐行读取"
		}
		fitMaterializedResponse(&response)
	}
	return response, nil
}

type limitedBuffer struct {
	bytes.Buffer
	limit    int
	exceeded bool
}

func (b *limitedBuffer) Write(content []byte) (int, error) {
	remaining := b.limit - b.Len()
	if remaining <= 0 {
		b.exceeded = true
		return 0, errors.New("output limit exceeded")
	}
	if len(content) > remaining {
		_, _ = b.Buffer.Write(content[:remaining])
		b.exceeded = true
		return remaining, errors.New("output limit exceeded")
	}
	return b.Buffer.Write(content)
}
