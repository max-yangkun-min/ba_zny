"""Private per-task CLI installed using public SDK attachApp; no TDX credentials."""

import argparse
import json
import sys
import urllib.request
import uuid
from pathlib import Path

APP_URL = __APP_URL__  # noqa: F821 - replaced before SDK installation
TASK_CAPABILITY = __TASK_CAPABILITY__  # noqa: F821 - replaced per task


def call(name, arguments):
    body = {
        "jsonrpc": "2.0",
        "id": str(uuid.uuid4()),
        "method": "tools/call",
        "params": {"name": name, "arguments": arguments},
    }
    request = urllib.request.Request(
        APP_URL + "/api/mcp",
        data=json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + TASK_CAPABILITY,
            "X-Trade-Client": "sandbox-cli",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=90) as response:
            envelope = json.load(response)
        if envelope.get("error"):
            raise ValueError("业务工具拒绝请求")
        result = envelope["result"]
        if result.get("isError"):
            raise ValueError(result["content"][0]["text"])
        return result.get("structuredContent", result)
    except Exception as error:
        # Never print headers or credentials as part of network errors.
        print(
            json.dumps(
                {
                    "error": str(error)
                    if isinstance(error, ValueError)
                    else "业务入口不可达或任务授权失效"
                },
                ensure_ascii=False,
            ),
            file=sys.stderr,
        )
        sys.exit(1)


parser = argparse.ArgumentParser(prog="trade-advisor")
sub = parser.add_subparsers(dest="command", required=True)
sub.add_parser("context")
data = sub.add_parser("data")
data.add_argument("key")
data.add_argument("--params", default="{}")
data.add_argument("--output")
batch = sub.add_parser("data-batch")
batch.add_argument("file", help="包含1至20个 {key,params} 请求的 JSON 数组")
batch.add_argument("--output")
progress = sub.add_parser("progress")
progress.add_argument("stage", choices=["data", "compute", "analyze", "save"])
progress.add_argument("message")
submit = sub.add_parser("submit")
submit.add_argument("file")
submit.add_argument("--request-id", required=True)
args = parser.parse_args()
if args.command == "context":
    value = call("task_context", {})
elif args.command == "data":
    value = call("get_data", {"key": args.key, "params": json.loads(args.params)})
elif args.command == "data-batch":
    with open(args.file, encoding="utf-8") as file:
        value = call("get_data_batch", {"queries": json.load(file)})
elif args.command == "progress":
    value = call("report_progress", {"stage": args.stage, "message": args.message})
elif args.command == "submit":
    with open(args.file, encoding="utf-8") as file:
        value = call(
            "submit_result", {"request_id": args.request_id, "result": json.load(file)}
        )
if getattr(args, "output", None):
    path = Path(args.output)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
    print(
        json.dumps(
            {
                "saved_to": str(path),
                "succeeded": value.get("succeeded"),
                "failed": value.get("failed"),
                "market_time": value.get("market_time"),
            },
            ensure_ascii=False,
        )
    )
else:
    print(json.dumps(value, ensure_ascii=False))
