"""Summary of recent calls from the transcripts: speed, false interruptions, tools, HR callbacks, outcomes.

Run (Git Bash, from hr-voice-agent):
    C:/Users/Operations/aimsbot-voice-envs/agent/Scripts/python.exe scripts/call_report.py            # today
    C:/Users/Operations/aimsbot-voice-envs/agent/Scripts/python.exe scripts/call_report.py 2026-12-28 # one day
    C:/Users/Operations/aimsbot-voice-envs/agent/Scripts/python.exe scripts/call_report.py all
Writes the same report to logs/reports/report_<day>.txt.
"""

from __future__ import annotations

import glob
import json
import os
import re
import statistics
import sys
from datetime import date

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DAY = sys.argv[1] if len(sys.argv) > 1 else date.today().isoformat()
HR_LINE = re.compile(r"HR (team|person|team member)?.{0,30}(call|get back|confirm)|I('| a)m not sure|I don'?t know", re.I)


def pct(v, q):
    v = sorted(v)
    return round(v[min(len(v) - 1, int(len(v) * q))], 2) if v else "-"


def med(v):
    return round(statistics.median(v), 2) if v else "-"


files = sorted(glob.glob(os.path.join(ROOT, "logs", "transcripts", "*.jsonl")))
if DAY != "all":
    files = [f for f in files if os.path.basename(f).startswith(DAY)]
out, all_answer, all_filler = [], [], []
totals = {"calls": 0, "barge_ins": 0, "false_barge_ins": 0, "blocked": 0, "switches": 0, "callbacks": 0, "booked": 0,
          "not_interested": 0}
hr_lines = []
for f in files:
    rows = [json.loads(line) for line in open(f, encoding="utf-8") if line.strip()]
    if not rows:
        continue
    totals["calls"] += 1
    answer = [r["answer_s"] for r in rows if "answer_s" in r]
    filler_old = [r["latency"] for r in rows if "latency" in r]  # Pipecat's number = first sound (often the filler)
    all_answer += answer
    all_filler += filler_old
    summ = next((r["summary"] for r in rows if "summary" in r), {})
    tools = [r["text"] for r in rows if r["who"] == "tool"]
    blocked = sum(1 for t in tools if "'ok': False" in t)
    callbacks = sum(1 for t in tools if t.startswith("request_hr_callback"))
    booked = any(t.startswith(("book_interview", "confirm_interview")) and "'ok': True" in t for t in tools)
    ni = any(t.startswith("mark_not_interested") and "'ok': True" in t for t in tools)
    switches = sum(1 for r in rows if r["who"] == "system" and "switched to" in r["text"])
    for k, v in (("blocked", blocked), ("switches", switches), ("callbacks", callbacks), ("booked", int(booked)),
                 ("not_interested", int(ni)), ("barge_ins", summ.get("barge_ins", 0)),
                 ("false_barge_ins", summ.get("false_barge_ins", 0))):
        totals[k] += v
    for r in rows:
        if r["who"] == "agent" and HR_LINE.search(r["text"]):
            hr_lines.append(f"{os.path.basename(f)[:19]}  {r['text'][:110]}")
    outcome = "booked" if booked else "not interested" if ni else "callback" if callbacks else "-"
    out.append(f"{os.path.basename(f)[:19]}  turns {len(answer):2d}  answer median {med(answer)}s p90 {pct(answer, .9)}s  "
               f"barge-ins {summ.get('barge_ins', '-')}/false {summ.get('false_barge_ins', '-')}  tools {len(tools)} "
               f"(blocked {blocked})  model switches {switches}  outcome {outcome}")

lines = [f"Call report for {DAY}: {totals['calls']} calls", ""]
lines += ["Per call:"] + ["  " + x for x in out] + [""]
lines += ["Totals:",
          f"  real answer audio after the caller stops: median {med(all_answer)}s, p90 {pct(all_answer, .9)}s, "
          f"over 1.5 s: {sum(1 for v in all_answer if v > 1.5)}/{len(all_answer)}",
          f"  Pipecat's number (first sound, usually the filler): median {med(all_filler)}s",
          f"  barge-ins {totals['barge_ins']}, of them false (backchannel/noise) {totals['false_barge_ins']}",
          f"  tool calls blocked by the rules {totals['blocked']}, LLM model switches {totals['switches']}",
          f"  outcomes: booked {totals['booked']}, not interested {totals['not_interested']}, HR callbacks {totals['callbacks']}",
          "", f"Lines where the agent handed over to HR or did not know ({len(hr_lines)}):"]
lines += ["  " + x for x in hr_lines] or ["  none"]
text = "\n".join(lines)
print(text)
os.makedirs(os.path.join(ROOT, "logs", "reports"), exist_ok=True)
open(os.path.join(ROOT, "logs", "reports", f"report_{DAY}.txt"), "w", encoding="utf-8").write(text + "\n")
