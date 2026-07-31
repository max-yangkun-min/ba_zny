"""Small OpenAI-compatible Provider used for local multi-Provider testing."""

from __future__ import annotations

import argparse
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any


class Handler(BaseHTTPRequestHandler):
    provider_name = "mock"
    model_id = "shared/model"

    def do_GET(self) -> None:  # noqa: N802
        if self.path.rstrip("/").endswith("/models"):
            self._json_response(
                {
                    "data": [
                        {
                            "id": self.model_id,
                            "input_modalities": ["text"],
                            "context_window": 32768,
                        }
                    ]
                }
            )
            return
        self.send_error(404)

    def do_POST(self) -> None:  # noqa: N802
        if not self.path.rstrip("/").endswith("/chat/completions"):
            self.send_error(404)
            return
        content_length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(content_length) or b"{}")
        wire_model = str(payload.get("model") or "")
        print(
            json.dumps(
                {
                    "provider": self.provider_name,
                    "model": wire_model,
                    "path": self.path,
                },
                ensure_ascii=False,
            ),
            flush=True,
        )
        message = f"来自 {self.provider_name}，收到模型 {wire_model}"
        if payload.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            chunks = (
                {"choices": [{"delta": {"role": "assistant"}}]},
                {"choices": [{"delta": {"content": message}}]},
                {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            )
            for chunk in chunks:
                self.wfile.write(
                    f"data: {json.dumps(chunk, ensure_ascii=False)}\n\n".encode()
                )
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self._json_response(
            {
                "choices": [
                    {
                        "message": {"role": "assistant", "content": message},
                        "finish_reason": "stop",
                    }
                ]
            }
        )

    def log_message(self, format: str, *args: Any) -> None:
        return

    def _json_response(self, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--name", required=True)
    parser.add_argument("--model", default="shared/model")
    args = parser.parse_args()
    handler = type(
        "ConfiguredHandler",
        (Handler,),
        {"provider_name": args.name, "model_id": args.model},
    )
    print(
        f"Mock Provider {args.name} listening on http://127.0.0.1:{args.port}/v1",
        flush=True,
    )
    ThreadingHTTPServer(("127.0.0.1", args.port), handler).serve_forever()


if __name__ == "__main__":
    main()
