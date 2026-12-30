"""Phase 1: web call in the browser.

Run:   C:\\Users\\Operations\\aimsbot-voice-envs\\agent\\Scripts\\python bot.py
Open:  http://localhost:7860/client   and press Connect.
Pick a CRM candidate: http://localhost:7860/client?candidate=123  (or set call.candidate_id in config.yaml)
"""

from __future__ import annotations

from pipecat.runner.types import RunnerArguments, SmallWebRTCRunnerArguments
from pipecat.transports.base_transport import TransportParams
from pipecat.transports.smallwebrtc.transport import SmallWebRTCTransport

from agent.call import run_call
from agent.settings import load_settings

SETTINGS = load_settings()


async def bot(runner_args: RunnerArguments):
    if not isinstance(runner_args, SmallWebRTCRunnerArguments):
        raise RuntimeError("bot.py is the web demo. Phone calls use phone\\audiosocket_server.py (Phase 3, see docs\\PHONE_SETUP.md).")
    body = runner_args.body or {}
    wa_call = None if isinstance(body, dict) else body  # a WhatsApp call: Pipecat passes the call itself
    if wa_call:
        body = {}
    transport = SmallWebRTCTransport(
        webrtc_connection=runner_args.webrtc_connection,
        params=TransportParams(audio_in_enabled=True, audio_out_enabled=True),
    )
    try:
        await run_call(transport, SETTINGS, channel="whatsapp" if wa_call else "web",
                       candidate_id=(str(SETTINGS.get("call.whatsapp_candidate_id") or "") if wa_call else str(body.get("candidate") or "")) or None)
    finally:
        if wa_call:
            await hang_up_whatsapp(wa_call.id)


async def hang_up_whatsapp(call_id: str) -> None:
    """End the call on the caller's phone too, when the agent said goodbye (harmless if they hung up first)."""
    import os

    import aiohttp
    from loguru import logger
    from pipecat.transports.whatsapp.api import WhatsAppApi

    try:
        async with aiohttp.ClientSession(timeout=aiohttp.ClientTimeout(total=10)) as http:
            api = WhatsAppApi(whatsapp_token=os.environ["WHATSAPP_TOKEN"], session=http,
                              phone_number_id=os.environ["WHATSAPP_PHONE_NUMBER_ID"])
            await api.terminate_call_to_whatsapp(call_id)
    except Exception as e:  # noqa: BLE001
        logger.warning(f"WhatsApp hang-up failed: {type(e).__name__}")


if __name__ == "__main__":
    import sys

    from agent.background import BackgroundStream
    from pipecat.runner.run import main

    if "--whatsapp" in sys.argv:
        import os

        from whatsapp.creds import load
        os.environ.update(load())

    if sys.platform == "win32":
        # Above other programs: with a video render on this PC the bot stalled for seconds (live 2026-12-28 23:40).
        import ctypes
        k32 = ctypes.WinDLL("kernel32")
        k32.GetCurrentProcess.restype = ctypes.c_void_p
        k32.SetPriorityClass.argtypes = (ctypes.c_void_p, ctypes.c_uint32)
        k32.SetPriorityClass(k32.GetCurrentProcess(), 0x00000080)  # HIGH_PRIORITY_CLASS

    sys.stderr = BackgroundStream(sys.stderr)  # before main(): it points the logger at sys.stderr
    main()
