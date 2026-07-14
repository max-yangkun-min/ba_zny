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
)

const duckDBWorker = `
import json, os, pathlib, resource, sys

try:
    import fcntl
except ImportError:
    fcntl = None

MAX_ROWS = 100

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
    cursor = db.execute(sql)
    columns = [item[0] for item in (cursor.description or [])]
    fetched = cursor.fetchmany(MAX_ROWS + 1)
    rows = [dict(zip(columns, row)) for row in fetched[:MAX_ROWS]]
    print(json.dumps({
        "ok": True,
        "mode": "sql",
        "columns": columns,
        "returned_rows": len(rows),
        "truncated": len(fetched) > MAX_ROWS,
        "rows": rows,
    }, ensure_ascii=False, default=str))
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
	Columns      []string         `json:"columns"`
	ReturnedRows int              `json:"returned_rows"`
	Truncated    bool             `json:"truncated"`
	Rows         []map[string]any `json:"rows"`
}

func runSQL(target, display string, typ Type, query string) (QueryResult, error) {
	query = strings.TrimSpace(query)
	if query == "" {
		return QueryResult{}, errors.New("--sql 不能为空")
	}
	if len(query) > 8_000 {
		return QueryResult{}, errors.New("--sql 不能超过 8000 个字符")
	}
	request, _ := json.Marshal(map[string]string{"path": target, "type": string(typ), "sql": query})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	temp, err := os.MkdirTemp("", "blade-duckdb-")
	if err != nil {
		return QueryResult{}, err
	}
	defer os.RemoveAll(temp)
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
	response := QueryResult{
		OK:           true,
		Mode:         "sql",
		FilePath:     display,
		DetectedType: typ,
		Columns:      worker.Columns,
		ReturnedRows: worker.ReturnedRows,
		Truncated:    worker.Truncated,
		Rows:         worker.Rows,
	}
	if encoded, _ := json.Marshal(response); len(encoded) > maxResponseBytes {
		return QueryResult{}, errors.New("SQL 输出超过上下文安全限制，请收紧查询字段或条件")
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
