"""Relay for the WhatsApp call test (port 7870).

Meta -> this relay. A call from a test caller goes to the voice agent. EVERYTHING else (all candidates' messages,
receipts and calls) goes on to the live CRM byte for byte, with Meta's signature. If the live CRM cannot be reached,
Meta gets an error, so Meta sends the message again later instead of losing it.
Other paths (/client ...) are passed to the voice agent, so the browser link works through the same tunnel.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import os
import sys
from datetime import datetime
from pathlib import Path

import aiohttp
from aiohttp import web

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from whatsapp.creds import load  # noqa: E402

LIVE = os.environ.get("WA_LIVE_URL", "https://bot.aimstech.net/api/webhook/whatsapp")
BOT = os.environ.get("WA_BOT_URL", "http://127.0.0.1:7860")
CALLERS = set((Path(__file__).parent / "test_callers.txt").read_text(encoding="utf-8").split())  # one number a line, 92...
PORT = int(os.environ.get("WA_RELAY_PORT", "7870"))
C = load()
HOP = {"host", "content-length", "connection", "transfer-encoding", "keep-alive", "accept-encoding", "content-encoding"}


def log(*parts) -> None:
    print(datetime.now().strftime("%H:%M:%S"), *parts, flush=True)


def test_call_events(raw: bytes) -> list[str]:
    """Events of the test caller's calls, or [] when this payload is not only that."""
    try:
        values = [ch["value"] for e in json.loads(raw)["entry"] for ch in e["changes"]]
        calls = [c for v in values for c in v.get("calls", [])]
        if not calls or any(v.get("messages") for v in values):
            return []
        if any(v["metadata"]["phone_number_id"] != C["WHATSAPP_PHONE_NUMBER_ID"] for v in values):
            return []
        return [c["event"] for c in calls] if all(c.get("from") in CALLERS for c in calls) else []
    except (ValueError, KeyError, TypeError, AttributeError):
        return []


def signed(raw: bytes, header: str | None) -> bool:
    want = "sha256=" + hmac.new(C["WHATSAPP_APP_SECRET"].encode(), raw, hashlib.sha256).hexdigest()
    return hmac.compare_digest(want, header or "")


async def send(app, url: str, raw: bytes, headers, timeout: float) -> tuple[int, bytes]:
    keep = {k: v for k, v in headers.items() if k.lower() in ("content-type", "x-hub-signature-256", "x-hub-signature", "user-agent")}
    async with app["http"].post(url, data=raw, headers=keep, timeout=aiohttp.ClientTimeout(total=timeout)) as r:
        return r.status, await r.read()


async def verify(request: web.Request) -> web.Response:
    q = request.query
    if q.get("hub.mode") == "subscribe" and hmac.compare_digest(q.get("hub.verify_token", ""), C["WHATSAPP_WEBHOOK_VERIFICATION_TOKEN"]):
        log("Meta checked the address: ok")
        return web.Response(text=q.get("hub.challenge", ""))
    return web.Response(status=403)


async def receive(request: web.Request) -> web.Response:
    raw = await request.read()
    events = test_call_events(raw)
    if events and not signed(raw, request.headers.get("X-Hub-Signature-256")):
        log("test call event with a wrong signature: left to the live CRM")
        events = []
    if events:
        try:
            status, _ = await send(request.app, BOT + "/whatsapp", raw, request.headers, 15)
            log("TEST CALL", events, "-> voice agent", status)
            if status < 400 or "connect" not in events:
                return web.Response(text="ok")
        except Exception as e:  # noqa: BLE001
            log("TEST CALL", events, "voice agent not reachable:", type(e).__name__)
            if "connect" not in events:
                return web.Response(text="ok")
        log("test call handed to the live CRM (HR rings)")
    for attempt in (1, 2):
        try:
            status, body = await send(request.app, LIVE, raw, request.headers, 12)
            log("-> live CRM", status, len(raw), "bytes")
            if status < 500 or attempt == 2:
                return web.Response(status=status, body=body)
        except Exception as e:  # noqa: BLE001
            log("live CRM not reachable:", type(e).__name__, "try", attempt)
    return web.Response(status=502)


async def to_bot(request: web.Request) -> web.StreamResponse:
    if request.path.startswith("/whatsapp"):
        return web.Response(status=404)
    try:
        async with request.app["http"].request(request.method, BOT + request.path_qs, data=await request.read(), allow_redirects=False,
                                               headers={k: v for k, v in request.headers.items() if k.lower() not in HOP}) as r:
            return web.Response(status=r.status, body=await r.read(), headers={k: v for k, v in r.headers.items() if k.lower() not in HOP})
    except aiohttp.ClientError:
        return web.Response(status=502, text="voice agent is not running")


async def http(app):
    app["http"] = aiohttp.ClientSession()
    yield
    await app["http"].close()


app = web.Application(client_max_size=20 * 2**20)
app.cleanup_ctx.append(http)
app.router.add_get("/wa", verify)
app.router.add_post("/wa", receive)
app.router.add_route("*", "/{tail:.*}", to_bot)
if __name__ == "__main__":
    log("relay on", PORT, "| test callers", len(CALLERS), "| rest ->", LIVE)
    web.run_app(app, host="127.0.0.1", port=PORT, print=None)
