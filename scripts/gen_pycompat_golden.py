"""Generate the fixed format contract with Python 3.12's standard library."""
import datetime
import json
from pathlib import Path

numbers = ["0", "-0", "-0.0", "1.0", "1.50", "1E5", "1e15", "1e16", "1234567.5", "1e-05", "0.0001", "1e400", "-1e400", "1e-400", "123456789012345678901234567890", "NaN", "Infinity", "-Infinity"]
strings = ["", "it's", 'a"b', 'it\'s "quoted"', "\x00\x08\x0c\n\r\t\x1b\x7f", "\x1b[31mERR\x1b[0m", "\u00a0", "\u200b", "\u2028\u2029", "😀中文", "<>&", r"\u2028\u2029", "\\'"]
times = ["2026-10-04T12:00:00+00:00", "2026-10-04T12:00:00.123456789+00:00", "2026-10-04T12:00:00+08:00", "2026-10-04T12:00:00.000001+08:00"]
values = ['null', 'false', 'true', '""', '[]', '{}', '[1.0, true, null, "it\'s"]', '{"z": 1E5, "a": {"b": "\\u2028", "a": -0}}', '{"tool_call_id":"call","answer":{"tool_call_id":"nested","value":1.50}}']
def sorted_maps(v):
    if isinstance(v, dict):
        return {key: sorted_maps(v[key]) for key in sorted(v)}
    if isinstance(v, list):
        return [sorted_maps(item) for item in v]
    return v

def dump(v):
    return json.dumps(v, ensure_ascii=False)

result = {
    "numbers": [{"raw": raw, "str": str(json.loads(raw)), "json": dump(json.loads(raw)), "truthy": bool(json.loads(raw))} for raw in numbers],
    "strings": [{"value": value, "repr": repr(value), "json": dump(value)} for value in strings],
    "times": [{"input": value, "output": datetime.datetime.fromisoformat(value).isoformat()} for value in times],
    "values": [{"raw": raw, "str": str(sorted_maps(json.loads(raw))), "repr": repr(sorted_maps(json.loads(raw))), "ordered_repr": repr(json.loads(raw)), "json": dump(json.loads(raw)), "omitted_json": dump({k: v for k, v in json.loads(raw).items() if k != "tool_call_id"}) if isinstance(json.loads(raw), dict) else dump(json.loads(raw)), "truthy": bool(json.loads(raw))} for raw in values],
}
path = Path(__file__).resolve().parents[1] / "ba/internal/pycompat/testdata/golden.json"
# One record per line keeps the checked-in fixture reviewable without padding.
path.write_text("{\n" + ",\n".join(f'  "{key}": [\n' + ",\n".join("    " + json.dumps(row, ensure_ascii=True) for row in rows) + "\n  ]" for key, rows in result.items()) + "\n}\n")
