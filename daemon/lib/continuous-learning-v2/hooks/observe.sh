#!/usr/bin/env bash
# Nokta Continuous Learning v2 Observe Hook
# Called by Claude Code before/after tool use. Reads the hook JSON from stdin
# and appends one compact observation to the project's .clv2 store.
# It never fails the tool call: hooks must be fail-open for the agent.
set -u

PROJECT_ROOT="${NOKTA_CLV2_PROJECT_ROOT:-${CLAUDE_PROJECT_DIR:-$PWD}}"
OBS_DIR="$PROJECT_ROOT/.clv2/observations/$(basename "$PROJECT_ROOT")"
mkdir -p "$OBS_DIR" 2>/dev/null || exit 0

# `python3 -` consumes stdin as its script, so capture the hook payload first.
HOOK_INPUT="$(cat 2>/dev/null || true)"
CLV2_HOOK_INPUT="$HOOK_INPUT" python3 - "$OBS_DIR" "${CLAUDE_HOOK_EVENT_NAME:-unknown}" <<'PY' 2>/dev/null || exit 0
import datetime
import json
import os
import sys

out_dir, event = sys.argv[1], sys.argv[2]
try:
    payload = json.loads(os.environ.get('CLV2_HOOK_INPUT') or '{}')
except Exception:
    payload = {}

tool = payload.get('tool_name') or payload.get('tool') or ''
summary = payload.get('tool_input') or payload.get('input') or {}
if isinstance(summary, dict):
    summary = {str(k): str(v)[:200] for k, v in list(summary.items())[:5]}

now = datetime.datetime.now(datetime.timezone.utc)
record = {
    'ts': now.isoformat(),
    'event': event,
    'tool': tool,
    'tool_input_summary': summary,
    'sessionId': payload.get('session_id') or '',
}
path = os.path.join(out_dir, now.strftime('%Y-%m-%d') + '.jsonl')
with open(path, 'a', encoding='utf-8') as handle:
    handle.write(json.dumps(record, ensure_ascii=False) + '\n')
PY

exit 0
