"""Browser actions use the actual SDK, Go durable queue and runner owner.

The former route-only /send adapter tests are replaced by these public consumer
scenarios; stop remains a control operation, tested by business-observer tests.
"""
from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import httpx
import pytest

from tests.test_replay_public_lifecycle import replay_public as replay_public, replay_public_binary as replay_public_binary

pytestmark = [pytest.mark.process, pytest.mark.asyncio]


@pytest.mark.parametrize("scenario", ["fresh", "native", "resume", "empty"])
@pytest.mark.parametrize("replay_public", ["short"], indirect=True)
async def test_background_actions_preserve_input_context_and_native_identity(replay_public, scenario):
    fixture = replay_public
    response = await fixture.public.patch(f"/api/sessions/{fixture.sid}/replay", json={"status": "autonomous"})
    assert response.status_code == 200, response.text
    if scenario == "native":
        history = fixture.manager.history_store(fixture.sid)
        for record in [
            {"kind": "run_start", "run_id": "browser-question-run", "run_spec": {}},
            {"kind": "message", "id": "browser-question-node", "loop_name": "root", "message": {"role": "assistant", "tool_calls": [{"id": "browser-question", "type": "function", "function": {"name": "AskUserQuestion", "arguments": json.dumps({"questions": [{"question": "Continue?", "options": [{"label": "Yes"}]}]})}}]}},
            {"kind": "run_end", "run_id": "browser-question-run", "status": "waiting_for_input", "pause_tool_data": {"tool_call_id": "browser-question", "name": "builtin:AskUserQuestion"}},
        ]:
            await asyncio.to_thread(history.append, record)
    async with httpx.AsyncClient(base_url=fixture.url) as http:
        if scenario == "resume":
            assert (await http.post("/fixture/pause", params={"session_id": fixture.sid})).status_code == 200
        root = Path(__file__).parents[1]
        process = await asyncio.create_subprocess_exec(
            str(root / "web/packages/agent-client/node_modules/.bin/vitest"), "run", "browser-extension/tests/background-send-process.test.ts", "--maxWorkers=1", "--no-file-parallelism",
            cwd=root, env={**os.environ, "BLADE_BROWSER_PUBLIC_URL":fixture.url, "BLADE_BROWSER_PUBLIC_SESSION":fixture.sid, "BLADE_BROWSER_SEND_SCENARIO":scenario}, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        try:
            out, err = await asyncio.wait_for(process.communicate(),20)
            assert process.returncode == 0, out.decode()+err.decode()
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
        if scenario == "empty":
            facts = (await http.get("/fixture/facts",params={"session_id":fixture.sid})).json()
            assert not any(entry.get("client_request_id") == "browser-request" for entry in facts["entries"])
            return
        async with asyncio.timeout(10):
            while True:
                facts = (await http.get("/fixture/facts",params={"session_id":fixture.sid})).json()
                users = [entry for entry in facts["entries"] if entry.get("message",{}).get("role")=="user" and entry.get("client_request_id")=="browser-request"]
                if users and any(entry.get("kind")=="run_end" and entry.get("run_id")==users[0].get("input_run_id") for entry in facts["entries"]):
                    break
                await asyncio.sleep(.01)
        assert len(users)==1 and users[0]["input_run_id"], facts
        text=json.dumps(users[0]["message"],ensure_ascii=False)
        if scenario=="resume":
            assert "继续之前未完成的任务" in text
        elif scenario=="fresh":
            assert "original browser input" in text
        contexts=[entry for entry in facts["entries"] if entry.get("kind")=="context" and "original browser page and safety data" in json.dumps(entry)]
        if scenario=="native":
            assert not contexts
            answers=[entry for entry in facts["entries"] if entry.get("kind")=="ask_user_answer" and entry.get("client_request_id")=="browser-request"]
            assert len(answers)==1 and answers[0]["data"]["tool_call_id"]=="browser-question"
            assert answers[0]["run_id"]==users[0]["input_run_id"]
        else:
            assert len(contexts)==1 and "original browser page and safety data" in json.dumps(contexts[0])
