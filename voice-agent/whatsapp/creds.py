"""WhatsApp credentials, read from the CRM's own database and .env when needed (never copied or printed)."""
from __future__ import annotations

import os
import sqlite3
from pathlib import Path

BACKEND = Path(os.environ.get("AIMSBOT_BACKEND", r"C:\Users\Operations\Desktop\aimsbot\backend"))
OFFICE = os.environ.get("WA_OFFICE", "Islamabad")


def load() -> dict[str, str]:
    db = sqlite3.connect(f"file:{(BACKEND / 'data' / 'aimsbot.db').as_posix()}?mode=ro", uri=True)
    try:
        phone_id, token = db.execute("SELECT phone_number_id, access_token FROM offices WHERE city = ?", (OFFICE,)).fetchone()
    finally:
        db.close()
    env = {}
    for row in (BACKEND / ".env").read_text(encoding="utf-8").splitlines():
        key, sep, value = row.partition("=")
        if sep:
            env[key.strip()] = value.strip().strip("\"'")
    return {"WHATSAPP_APP_SECRET": env["META_APP_SECRET"], "WHATSAPP_PHONE_NUMBER_ID": phone_id,
            "WHATSAPP_TOKEN": token, "WHATSAPP_WEBHOOK_VERIFICATION_TOKEN": env["WHATSAPP_VERIFY_TOKEN"]}
