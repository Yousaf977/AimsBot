"""Start ONE test phone call: the agent calls a number through Asterisk and the Android SIM gateway.

Usage (from the hr-voice-agent folder, with phone\\audiosocket_server.py already running):
    C:\\Users\\Operations\\aimsbot-voice-envs\\agent\\Scripts\\python.exe phone\\place_call.py 03001234567
    ... phone\\place_call.py 03001234567 --candidate 12      (CRM lead id the agent talks to)
    ... phone\\place_call.py 03001234567 --dry-run           (only print the call file, call nobody)

Safety: only numbers listed in config.yaml -> phone.allowed_numbers can be called.

How it works: it writes an Asterisk "call file" into /var/spool/asterisk/outgoing inside WSL
(wsl -u root, so no sudo password is needed). Asterisk picks the file up at once and:
  1. rings Local/<number>@ai-outbound -> Dial(PJSIP/<number>@android-gateway, 75 s) -> the phone dials the SIM call
  2. when the person answers, runs extension "agent" in [ai-outbound] -> AudioSocket(<uuid>, agent:9092)
The UUID -> candidate id pair is saved in phone.calls_file so the server knows who it is talking to.
"""

from __future__ import annotations

import argparse
import json
import re
import socket
import subprocess
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from agent.settings import Settings, load_settings  # noqa: E402


def digits(number: str) -> str:
    """'+92 300-123 4567' -> '923001234567'. Spaces, dashes and the plus sign are dropped."""
    return re.sub(r"\D", "", number or "")


def allowed(s: Settings, number: str) -> bool:
    wanted = digits(number)
    allowed_list = [digits(str(n)) for n in (s.get("phone.allowed_numbers") or []) if "X" not in str(n).upper()]
    return bool(wanted) and wanted in allowed_list


def call_file_text(number: str, call_uuid: str, candidate_id: str, wait_secs: int) -> str:
    return "\n".join([
        f"Channel: Local/{number}@ai-outbound",
        "MaxRetries: 0",                 # never call again automatically
        "RetryTime: 300",
        f"WaitTime: {wait_secs}",        # Asterisk's default is only 45 s; the phone needs time to ring
        "Context: ai-outbound",
        "Extension: agent",              # runs AudioSocket once the person answers
        "Priority: 1",
        f"Setvar: __CALL_UUID={call_uuid}",   # "__" = also visible on the dialling leg
        f"Setvar: __CANDIDATE_ID={candidate_id}",
        "Archive: yes",                  # keeps a copy with the result in /var/spool/asterisk/outgoing_done
        "",
    ])


def remember(s: Settings, call_uuid: str, candidate_id: str, number: str) -> Path:
    path = s.path("phone.calls_file", "data/phone_calls.json")
    path.parent.mkdir(parents=True, exist_ok=True)
    try:
        calls = json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, ValueError):
        calls = {}
    week_ago = time.time() - 7 * 86400
    calls = {k: v for k, v in calls.items() if float(v.get("created", 0)) > week_ago}
    calls[call_uuid] = {"candidate_id": candidate_id, "number": number, "created": time.time()}
    path.write_text(json.dumps(calls, indent=2), encoding="utf-8")
    return path


def server_running(port: int) -> bool:
    try:
        with socket.create_connection(("127.0.0.1", port), timeout=2):
            return True   # the server sees a connection without a UUID and simply closes it
    except OSError:
        return False


def send_to_asterisk(s: Settings, text: str, call_uuid: str) -> None:
    spool = str(s.get("phone.asterisk_spool", "/var/spool/asterisk")).rstrip("/")
    name = f"aims-{call_uuid}.call"
    # Write in tmp/ first, then move: Asterisk must never read a half-written call file.
    script = (f"mkdir -p {spool}/tmp && cat > {spool}/tmp/{name} && "
              f"chown asterisk:asterisk {spool}/tmp/{name} && mv {spool}/tmp/{name} {spool}/outgoing/{name}")
    cmd = ["wsl", "-d", str(s.get("phone.wsl_distro", "Ubuntu")), "-u", "root", "--exec", "sh", "-c", script]
    result = subprocess.run(cmd, input=text.encode(), capture_output=True, timeout=60)
    if result.returncode != 0:
        err = (result.stderr or result.stdout).decode(errors="replace").replace("\x00", "").strip()
        raise SystemExit(f"Could not hand the call to Asterisk in WSL (exit {result.returncode}): {err}")


def main() -> None:
    s = load_settings()
    ap = argparse.ArgumentParser(description="Place one test call through Asterisk + the Android gateway.")
    ap.add_argument("number", help="number to call; must be in config.yaml phone.allowed_numbers")
    ap.add_argument("--candidate", default="", help="CRM candidate id (default: call.candidate_id in config.yaml)")
    ap.add_argument("--dry-run", action="store_true", help="print the call file but do not call")
    args = ap.parse_args()

    number = digits(args.number)
    if not allowed(s, number):
        raise SystemExit(f"{args.number} is not in phone.allowed_numbers in config.yaml. Only listed test numbers "
                         "can be called. Add your own number there first (and keep the list short).")
    candidate_id = str(args.candidate or s.get("call.candidate_id") or "").strip()
    if not re.fullmatch(r"[A-Za-z0-9_-]*", candidate_id):
        raise SystemExit("The candidate id may only contain letters, digits, - and _.")
    port = int(s.get("phone.audiosocket_port", 9092))
    wait_secs = int(s.get("phone.dial_timeout_secs", 75)) + 10
    call_uuid = str(uuid.uuid4())
    text = call_file_text(number, call_uuid, candidate_id, wait_secs)

    if args.dry_run:
        print(text)
        print("(dry run: nothing was sent to Asterisk)")
        return
    if not server_running(port):
        raise SystemExit(f"The agent server is not running on port {port}. Start it first:\n"
                         "  ...\\python.exe phone\\audiosocket_server.py")
    path = remember(s, call_uuid, candidate_id, number)
    send_to_asterisk(s, text, call_uuid)
    print(f"Call started: {number}, candidate {candidate_id or '(demo)'}, call id {call_uuid}")
    print(f"The phone should ring within {wait_secs} s. Mapping saved in {path}.")
    print("Watch Asterisk:  wsl -d Ubuntu -u root asterisk -rvvv")


if __name__ == "__main__":
    main()
