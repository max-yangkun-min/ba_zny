---
name: helicone-debug
description: >
  Fetch and analyze Helicone LLM request/response logs for debugging agent behavior.
  Use this skill whenever the user shares a Helicone URL (containing helicone.ai),
  mentions a Helicone session or request ID, asks to "check Helicone", "look at the logs",
  "debug the LLM call", "what went wrong in this session", or wants to understand
  why the agent produced unexpected output. Also trigger when the user says things like
  "trace this request", "show me the prompt that was sent", or references a session ID
  pattern like "0312-0747-2vfg".
---

# Helicone Debug

Analyze LLM request/response logs from Helicone to help debug agent behavior.

## How it works

This project logs all LLM calls to Helicone via HTTP headers (see `core/src/blade_agent/core/llm.py`).
The debug script is bundled at `scripts/helicone_debug.py` (relative to this skill's base directory).

## Important: Free plan limitations

Helicone's Free plan does **not** return data from `POST /v1/request/query` (batch query).
Only these work:

- `GET /v1/request/{id}` — fetch a single request by ID (full request/response body included)
- `POST /v1/session/query` — list sessions with aggregate stats (no individual request details)

This means:
- **Single request URLs** (with `?requestId=xxx`): full data available
- **Session URLs** (without requestId): only session summary (request count, tokens, cost, latency)
- To get full details for a session, you need the individual request IDs from the Helicone dashboard

## Step 1: Identify what the user gave you

Parse the input to determine what you're working with:

- **Helicone URL with `?requestId=`**: extract the request ID, fetch that single request
- **Helicone session URL**: extract the session ID, show session summary
- **Plain session ID** (e.g., `0312-0747-2vfg`): treat as session
- **"latest" / "recent"**: show recent sessions

## Step 2: Fetch the data

The script path is `<skill-base-dir>/scripts/helicone_debug.py` where `<skill-base-dir>` is provided by the system when this skill is loaded. Run from the project root:

```bash
# Single request (best for debugging — gives full input/output)
uv run python <skill-base-dir>/scripts/helicone_debug.py "<helicone_url_with_requestId>"

# Session summary
uv run python <skill-base-dir>/scripts/helicone_debug.py "<session_url_or_id>"

# Recent sessions overview
uv run python <skill-base-dir>/scripts/helicone_debug.py --latest 5

# Raw JSON output (for programmatic analysis)
uv run python <skill-base-dir>/scripts/helicone_debug.py "<url>" --raw
```

The script auto-detects EU vs US region from the URL. Default is EU.

## Step 3: Analyze the results

After fetching, analyze the data to help the user debug. Focus on:

1. **Request analysis**: What prompt was sent? What tools were available? Was the system prompt correct?
2. **Response analysis**: What did the model return? Did it use the right tools? Was the reasoning sound?
3. **Error detection**: HTTP errors, token limits hit, unexpected model behavior
4. **Session flow**: For sessions, look at the sequence of interactions — where did things go wrong?

Common issues to look for:
- System prompt missing key instructions
- Tool definitions incomplete or malformed
- Model choosing wrong tool or hallucinating tool arguments
- Context window overflow (high prompt token count)
- Reasoning that went off-track (check the `reasoning` field)

## Step 4: Suggest fixes

Based on the analysis, suggest concrete code changes:
- If the prompt is wrong → point to where it's defined in the codebase
- If a tool definition is incomplete → show what to add
- If the model behavior is unexpected → suggest prompt adjustments or model parameter changes

Always reference specific files and line numbers when suggesting fixes.
