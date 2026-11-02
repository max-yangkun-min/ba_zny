"""Process identity probe shared by BSS background task operations."""

from collections.abc import Sequence

_PROBE_SCRIPT = r"""
for p in "$@"; do
  if [ -r "/proc/$p/cmdline" ]; then
    printf '%s\t' "$p"
    tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null
    printf '\n'
  else
    printf '%s\t\n' "$p"
  fi
done
"""


def parse_probe_output(output: str, expected: Sequence[int]) -> dict[int, str]:
    """Parse the probe script's ``<pid>\\t<cmdline>`` lines.

    Missing pids map to an empty string, which callers treat as MISMATCH.
    """
    seen: dict[int, str] = {pid: "" for pid in expected}
    for line in output.splitlines():
        pid_text, _, cmdline = line.partition("\t")
        try:
            pid = int(pid_text.strip())
        except ValueError:
            continue
        if pid in seen:
            seen[pid] = cmdline.strip()
    return seen
