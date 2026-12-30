"""python whatsapp/switch.py status | on | off | guard [minutes]
on    = this number's webhooks come to this PC (relay). Only this number; other offices are not touched.
off   = straight back to the live CRM.
guard = switches off by itself when the relay or its public link stops answering, or after the time limit.
"""
from __future__ import annotations

import json
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from whatsapp.creds import load  # noqa: E402

PUBLIC = "https://imprudent-referee-student.ngrok-free.dev"
LOG = ROOT.parent / "work" / "wa_switch.log"
C = load()


def graph(body: dict | None = None) -> dict:
    url = f"https://graph.facebook.com/v23.0/{C['WHATSAPP_PHONE_NUMBER_ID']}" + ("" if body else "?fields=display_phone_number,webhook_configuration")
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body else None,
                                 headers={"Authorization": "Bearer " + C["WHATSAPP_TOKEN"], "Content-Type": "application/json"})
    try:
        return json.load(urllib.request.urlopen(req, timeout=20))
    except urllib.error.HTTPError as e:
        return {"error": json.load(e).get("error", {}).get("message", str(e))}
    except OSError as e:
        return {"error": type(e).__name__}


def on() -> dict:
    return graph({"webhook_configuration": {"override_callback_uri": PUBLIC + "/wa", "verify_token": C["WHATSAPP_WEBHOOK_VERIFICATION_TOKEN"]}})


def off() -> dict:
    return graph({"webhook_configuration": {"override_callback_uri": ""}})


def is_on() -> bool | None:
    r = graph()
    return None if "error" in r else PUBLIC in json.dumps(r.get("webhook_configuration", {}))


def alive() -> bool:
    try:
        req = urllib.request.Request(PUBLIC + "/wa", headers={"ngrok-skip-browser-warning": "1"})
        urllib.request.urlopen(req, timeout=10)
    except urllib.error.HTTPError as e:
        return e.code == 403  # the relay's own answer to a check without the token
    except OSError:
        return False
    return False


def say(*p) -> None:
    text = time.strftime("%Y-%m-%d %H:%M:%S ") + " ".join(map(str, p))
    print(text, flush=True)
    with LOG.open("a", encoding="utf-8") as f:
        f.write(text + "\n")


def guard(minutes: float) -> None:
    end, misses = time.time() + minutes * 60, 0
    say("guard started,", minutes, "minutes")
    while True:
        misses = 0 if alive() else misses + 1
        why = "time limit" if time.time() > end else "relay or link down" if misses >= 3 else ""
        if why:
            say("switching off:", why, off())
            if is_on() is False:
                say("0371 is back on the live CRM")
                return
        elif is_on() is False:
            say("already off, guard ends")
            return
        time.sleep(15)


if __name__ == "__main__":
    cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
    if cmd == "guard":
        guard(float(sys.argv[2]) if len(sys.argv) > 2 else 90)
    elif cmd in ("on", "off"):
        say(cmd, on() if cmd == "on" else off())
    print(json.dumps(graph()))
