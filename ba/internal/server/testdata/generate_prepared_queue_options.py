"""Run from repo root: uv run python ba/internal/server/testdata/generate_prepared_queue_options.py."""
import json
from pathlib import Path

from blade_agent.server.socket_schemas import PreparedSendOptions

base = {"id": "source", "label": "资料", "content": "你好 <quote>"}
cases = {
    "empty": {},
    "nullable_options": {"mode": None, "thinking_override": None, "model": None},
    "options": {"mode": "executing", "thinking_override": False, "reasoning_level": "xhigh"},
    "empty_attachments": {"context_attachments": []},
    "context": {"context_attachments": [{**base, "data": {"rate": 1e-7, "amount": 9007199254740993, "nested": None}}]},
    "file_reference": {"context_attachments": [{**base, "files": [{"name": "财务.xlsx", "session_id": "s1", "path": "/reports/a.xlsx"}]}]},
    "file_name_only": {"context_attachments": [{**base, "files": [{"name": "报告", "session_id": None, "path": None}]}]},
    "nullable_data": {"context_attachments": [{**base, "data": None, "files": []}]},
    "unknown_option": {"runtime_env": {"key": "not-accepted"}},
    "invalid_mode": {"mode": "unknown"},
    "invalid_reasoning": {"reasoning_level": "unknown"},
    "null_attachments": {"context_attachments": None},
    "missing_label": {"context_attachments": [{"id": "source", "content": "T"}]},
    "duplicate_sources": {"context_attachments": [base, base]},
    "invalid_data": {"context_attachments": [{**base, "data": []}]},
    "null_files": {"context_attachments": [{**base, "files": None}]},
    "unpaired_file": {"context_attachments": [{**base, "files": [{"name": "file", "path": "a.xlsx"}]}]},
    "traversal": {"context_attachments": [{**base, "files": [{"name": "file", "session_id": "s", "path": "../a.xlsx"}]}]},
    "windows_path": {"context_attachments": [{**base, "files": [{"name": "file", "session_id": "s", "path": "C:\\a.xlsx"}]}]},
    "unknown_file_field": {"context_attachments": [{**base, "files": [{"name": "file", "host_path": "/private"}]}]},
}
output = []
for name, value in cases.items():
    case = {"name": name, "input": value}
    try:
        parsed = PreparedSendOptions.model_validate(value)
    except ValueError:
        case["valid"] = False
    else:
        case.update(valid=True, normalized=parsed.model_dump(exclude_none=True, exclude_unset=True))
    output.append(case)
Path(__file__).with_name("prepared_queue_options.json").write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n")
