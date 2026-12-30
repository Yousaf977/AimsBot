"""Functions the LLM can call during the call: open days, booking, HR callback, ending the call."""

from __future__ import annotations

import asyncio
import re
from datetime import date
from typing import Any

from loguru import logger
from pipecat.adapters.llm.schemas.function_schema import FunctionSchema
from pipecat.adapters.llm.schemas.tools_schema import ToolsSchema
from pipecat.frames.frames import EndWorkerFrame, FunctionCallResultProperties, TTSSpeakFrame
from pipecat.processors.frame_processor import FrameDirection
from pipecat.services.llm_service import FunctionCallParams

from . import rules
from .urdu import in_urdu
from .booking import BookingError, Candidate, CrmUnreachable, format_time
from .transcript import Transcript

SCHEMAS = [
    FunctionSchema(
        name="get_interview_slots",
        description="Get the open walk-in interview days and the walk-in time window for the candidate's office.",
        properties={}, required=[],
    ),
    FunctionSchema(
        name="book_interview",
        description="Call as soon as the candidate has given a day AND a time. The system itself reads it back and asks for a yes; after their yes, call it again with the same values. Never invent a time.",
        properties={
            "date": {"type": "string", "description": "Interview date as YYYY-MM-DD, from the open days."},
            "weekday": {"type": "string", "description": "English weekday of that date, e.g. Monday, copied from the open days."},
            "time": {"type": "string", "description": "The exact time the candidate said, written as H:MM PM. Never a time they did not say."},
        },
        required=["date", "weekday", "time"],
    ),
    FunctionSchema(
        name="confirm_interview",
        description="The candidate confirmed the interview they already have booked.",
        properties={}, required=[],
    ),
    FunctionSchema(
        name="request_hr_callback",
        description="Ask a human HR person to call the candidate back (unknown answer, complaint, rejection question, salary negotiation).",
        properties={"reason": {"type": "string", "description": "What the candidate needs, in English."}},
        required=["reason"],
    ),
    FunctionSchema(
        name="mark_not_interested",
        description="The candidate said they do not want this job.",
        properties={"reason": {"type": "string", "description": "Their reason, in English, if they gave one."}},
        required=[],
    ),
    FunctionSchema(
        name="end_call",
        description="Say goodbye and hang up. Only after the candidate has said goodbye or has no more questions; never in the same reply as an answer to their question.",
        properties={}, required=[],
    ),
]



# The candidate may end the call only by saying so; a question always keeps the call open.
END_RE = re.compile(r"(bye|بائی|بائے|گڈ ?بائی|allah hafiz|khuda hafiz|khudahafiz|اللہ حافظ|خدا حافظ|shukriya|shukria|شکریہ|thank|thanks|"
                    r"that'?s all|no more|nothing else|bas|بس|nahi|nahin|نہیں|no\b|ok bye|baad mein|بعد میں)", re.I)
ASK_RE = re.compile(r"[?؟]|(?<!\w)(کیا|کون|کب|کہاں|کتن|کیسے|کیوں|kya|kon|kaun|kab|kahan|kitn|kaise|kyun|what|when|where|how|which|why)(?!\w)", re.I)

NOT_INTERESTED_RE = re.compile(r"(not interested|no interest|interested nahi|interest nahi|dilchaspi nahi|nahi chahiye|nahin chahiye|"
                               r"nahi karni|nahi karna|nahi aana|nahi aaunga|nahi aaungi|no thanks|don'?t want|do not want|"
                               r"انٹرسٹڈ نہیں|انٹرسٹ نہیں|دلچسپی نہیں|نہیں چاہیے|نہیں چاہئے|نہیں کرنی|نہیں کرنا|نہیں آنا|نہیں آؤں)", re.I)
YES_RE = re.compile(r"(?<!\w)(haan|han|ha|ji|jee|yes|yeah|right|bilkul|sahi|ہاں|ہا|جی|بالکل|صحیح|درست)(?!\w)", re.I)


OK_RE = re.compile(r"^(ok|okay|theek hai|thik hai|اوکے|ٹھیک ہے|اچھا ٹھیک ہے)[\s.!,۔،]*$", re.I)


def candidate_done(text: str) -> bool:
    text = text or ""
    return bool(END_RE.search(text)) and not ASK_RE.search(text)

def open_days_for_llm(days: list[dict[str, Any]]) -> list[dict[str, Any]]:
    out = []
    for d in days:
        day = date.fromisoformat(d["date"])
        out.append({"date": d["date"], "weekday": day.strftime("%A"), "day_of_month": day.day, "month": day.strftime("%B")})
    return out


def check_weekday(day_iso: str, weekday: str) -> None:
    """Stops a booking when the model paired a date with the wrong weekday."""
    try:
        real = date.fromisoformat(day_iso).strftime("%A")
    except ValueError as e:
        raise BookingError(f"Date '{day_iso}' is not YYYY-MM-DD.") from e
    if weekday and weekday.strip().lower() != real.lower():
        raise BookingError(f"{day_iso} is a {real}, not {weekday}. Confirm the day with the candidate again.")


def tools_schema(with_slots: bool = True) -> ToolsSchema:
    """with_slots=False when the open days are already in the prompt: one tool less to pay for on every turn."""
    return ToolsSchema(standard_tools=[f for f in SCHEMAS if with_slots or f.name != "get_interview_slots"])


def register(llm, booking, candidate: Candidate, transcript: Transcript, state: dict[str, Any]) -> None:
    async def reply(params: FunctionCallParams, result: dict[str, Any], run_llm: bool = True) -> None:
        transcript.write("tool", f"{params.function_name}({dict(params.arguments)}) -> {result}")
        await params.result_callback(result, properties=FunctionCallResultProperties(run_llm=run_llm))

    def on_hold() -> bool:
        return bool(state.get("muted"))

    async def safe(params: FunctionCallParams, action) -> None:
        if on_hold() and params.function_name != "get_interview_slots":
            # The candidate put us on hold and is talking to someone else: change nothing in the CRM.
            await reply(params, {"ok": False, "error": "The candidate is talking to someone else. Do nothing; reply [silent]."})
            return
        try:
            await reply(params, await action())
        except BookingError as e:
            logger.warning(f"{params.function_name}: {e}")
            await reply(params, {"ok": False, "error": str(e)})
        except Exception as e:  # noqa: BLE001
            logger.exception(params.function_name)
            await reply(params, {"ok": False, "error": "System problem. Offer an HR callback instead."})
            state["had_error"] = True

    async def get_interview_slots(params: FunctionCallParams):
        async def go():
            data = await booking.open_days(candidate)
            return {"ok": True, "walk_in_window": data.get("interviewWindow"),
                    "open_days": open_days_for_llm(data["days"]),
                    "note": "Say each day exactly as its weekday and day_of_month here; never work out weekdays yourself."}
        await safe(params, go)

    async def say(params: FunctionCallParams, text: str) -> None:
        """A line spoken by the system itself: always true, and no second AI request (faster, saves quota)."""
        await params.llm.push_frame(TTSSpeakFrame((state.get("urdu") and in_urdu(text)) or text))

    def saved() -> tuple[str, str] | None:
        b = state.get("booked")
        if b:
            return b["interview_date"], b["interview_time"]
        if getattr(candidate, "interview_date", None):
            return candidate.interview_date, candidate.interview_time or ""
        return None

    def booked_line(verb: str = "booked") -> str:
        d, t = saved()
        place = state.get("office_address")
        where = f" at our {candidate.city} office, {place}" if place else f" at our {candidate.city} office"
        return f"Your interview is {verb} for {d} at {t}{where}."

    async def save_slot(day: date, clock: tuple[int, int], time_text: str) -> dict[str, Any]:
        """Books, then trusts only what the CRM holds. Live 2026-12-28 22:27: the CRM answered too late, the booking
        was saved anyway, and the candidate was told a different time."""
        try:
            booked = await booking.book(candidate, day.isoformat(), time_text)
        except CrmUnreachable:
            fresh = await booking.get_candidate(candidate.candidate_id)
            if not rules.same_slot(fresh.interview_date, fresh.interview_time, day, clock):
                booked = await booking.book(candidate, day.isoformat(), time_text)  # not saved: one more try
            else:
                booked = {"interview_date": fresh.interview_date, "interview_time": fresh.interview_time}
        if not rules.same_slot(booked.get("interview_date"), booked.get("interview_time"), day, clock):
            raise BookingError(f"The CRM saved {booked} instead. Call request_hr_callback and say HR will confirm the time.")
        return booked

    async def book_interview(params: FunctionCallParams):
        day_iso, time_text = params.arguments.get("date", ""), params.arguments.get("time", "")

        if on_hold():
            await safe(params, None)
            return
        try:
            try:
                check_weekday(day_iso, params.arguments.get("weekday", ""))
            except BookingError as e:
                wanted = str(params.arguments.get("weekday", "")).strip().lower()
                days = (await booking.open_days(candidate)).get("days", [])
                right = next((d["date"] for d in days if f"{date.fromisoformat(d['date']):%A}".lower() == wanted), None)
                if right:  # "Monday" with Tuesday's date: tell the AI the right date instead of leaving it to guess
                    raise BookingError(f"{e} The open {wanted.title()} is {right}: if they said {wanted.title()}, call "
                                       "book_interview now with that date.") from e
                raise
            day, hour, minute = await booking.check_slot(candidate, day_iso, time_text)
            clock, time_text = (hour, minute), format_time(hour, minute)
            spoken_day = f"{day:%A}, {day:%B} {day.day}"
            named = rules.asked_time(state)
            if named and clock not in named:  # they said 6, the AI wrote 6:30: use what they said
                clock = next(iter(named))
                day, _, _ = await booking.check_slot(candidate, day_iso, format_time(*clock))
                time_text = format_time(*clock)
            if not rules.agreed(state, day, clock):
                if not named and not rules.time_was_discussed(state, clock) and not state.get("time_asked"):
                    state["time_asked"] = True
                    text, why = f"What time can you come on {spoken_day}?", "The candidate has not given a time. Asked them."
                elif state.get("proposed") == (day_iso, clock) and state.get("unclear", 0) < 2:
                    state["unclear"] = state.get("unclear", 0) + 1
                    text, why = f"Sorry, is {spoken_day} at {time_text} okay for you? Please say yes or no.", "No clear yes yet. Asked again."
                elif state.get("proposed") == (day_iso, clock):
                    state["unclear"], state["proposed"] = 0, None
                    await reply(params, {"ok": False, "error": "Still no clear yes. Call request_hr_callback so HR can fix the time."})
                    return
                else:
                    state["proposed"], state["unclear"] = (day_iso, clock), 0
                    text, why = f"So, {spoken_day} at {time_text}. Is that right?", "Read back to the candidate. NOT booked yet: after their yes, call book_interview again."
                await reply(params, {"ok": False, "status": why}, run_llm=False)
                await say(params, text)
                return
            state["booked"] = await save_slot(day, clock, time_text)
            state["proposed"] = None
            state["asked_questions"] = True
            await reply(params, {"ok": True, "booked": state["booked"], "note": "The candidate has been told the day, time and address."}, run_llm=False)
            await say(params, booked_line() + " Do you have any questions for me?")
        except BookingError as e:
            logger.warning(f"book_interview: {e}")
            await reply(params, {"ok": False, "error": str(e) if not isinstance(e, CrmUnreachable) else
                                 "NOT booked, the system did not answer. Call request_hr_callback and say HR will confirm the time."})
        except Exception:  # noqa: BLE001
            logger.exception("book_interview")
            state["had_error"] = True
            await reply(params, {"ok": False, "error": "NOT booked. Call request_hr_callback instead."})

    async def confirm_interview(params: FunctionCallParams):
        if on_hold():
            await safe(params, None)
            return
        have = saved()
        if not have:
            await reply(params, {"ok": False, "error": "Nothing is booked yet, so nothing can be confirmed. Agree a day and a time, then call book_interview."})
            return
        said = rules.times_in(rules.normalise(state.get("last_bot", "")))
        if said and said != rules.times_in(have[1]):
            await reply(params, {"ok": False, "error": f"The saved interview is {have[0]} at {have[1]}, not the time you just said. "
                                                       "For the new time call book_interview."})
            return
        if not rules.clear_yes(state.get("last_user", "")) and state.get("confirm_asked", 0) < 2:
            state["confirm_asked"] = state.get("confirm_asked", 0) + 1
            await reply(params, {"ok": False, "status": "No clear yes yet. Asked again."}, run_llm=False)
            await say(params, f"Can you come on {have[0]} at {have[1]}? Please say yes or no.")
            return
        if not rules.clear_yes(state.get("last_user", "")):
            await reply(params, {"ok": False, "error": "Still no clear yes. Call request_hr_callback so HR can confirm with them."})
            return
        try:
            await booking.confirm(candidate)
        except Exception as e:  # noqa: BLE001 - the interview itself is already saved; only the "confirmed" mark is missing
            logger.warning(f"confirm_interview: {e!r}")
            transcript.write("error", f"confirmation not saved in the CRM: {e!r}"[:300])
        state["confirmed"] = True
        state["asked_questions"] = True
        await reply(params, {"ok": True, "note": "The candidate has been told the day, time and address."}, run_llm=False)
        await say(params, booked_line("confirmed") + " Do you have any questions for me?")

    async def log_quietly(reason: str) -> None:
        try:
            await booking.hr_callback(candidate, reason)
        except Exception as e:  # noqa: BLE001
            logger.warning(f"hr_callback: {e!r}")

    async def request_hr_callback(params: FunctionCallParams):
        async def go():
            reason = params.arguments.get("reason", "")
            state.setdefault("open_questions", []).append((reason, state.get("last_user", "")))
            n = state["callbacks"] = state.get("callbacks", 0) + 1
            if n > 1:  # live 2026-12-30: "Our HR team will call you back" five times in a row, and the caller got angry
                asyncio.create_task(log_quietly(reason))
                return {"ok": True, "note": "Logged. They already know HR will call: do NOT say it again. Answer what you can from the "
                        "company information; if it is not there, say in one short sentence that you do not have that detail, and go on "
                        "with the interview."}
            await booking.hr_callback(candidate, reason)
            state["callback_requested"] = True
            return {"ok": True, "note": "Logged. If you have not said it yet, tell them in one short sentence that HR will call them back."}
        await safe(params, go)

    async def mark_not_interested(params: FunctionCallParams):
        if on_hold():
            await reply(params, {"ok": False, "error": "The candidate is talking to someone else. Do nothing."}, run_llm=False)
            return
        said = state.get("last_user", "")
        if not (NOT_INTERESTED_RE.search(said) or (state.get("ni_asked") and YES_RE.search(said) and not ASK_RE.search(said))):
            # live 2026-12-28 20:55: a garbled transcript was read as "not interested" and the lead was closed
            first = not state.get("ni_asked")
            state["ni_asked"] = first
            logger.info(f"mark_not_interested held: not a clear no ({said!r}), asked={first}")
            note = ("Not clear yet. Ask once, in one short sentence: \"Just to confirm, you are not interested in this job?\" "
                    "Call mark_not_interested again only if they clearly say yes.") if first else \
                   "They did not confirm. They are still interested: carry on with the call."
            await reply(params, {"ok": False, "error": note}, run_llm=True)
            return
        # Logs it and ends the call itself: the AI sometimes said goodbye but forgot end_call, and the line stayed open.
        try:
            await booking.not_interested(candidate, params.arguments.get("reason", "") or "No reason given")
        except Exception as e:  # noqa: BLE001
            logger.warning(f"mark_not_interested: {e!r}")
        if state.get("ending"):
            await reply(params, {"ok": True}, run_llm=False)
            return
        state["ending"] = True
        await reply(params, {"ok": True, "note": "Logged. The call is ending."}, run_llm=False)
        await say(params, "Thank you for your time. Goodbye!")
        await params.llm.push_frame(EndWorkerFrame(), FrameDirection.UPSTREAM)

    async def end_call(params: FunctionCallParams):
        if on_hold():
            await reply(params, {"ok": False, "error": "The candidate is talking to someone else. Do nothing."}, run_llm=False)
            return
        if state.get("ending"):  # already said goodbye (e.g. mark_not_interested in the same turn)
            await reply(params, {"ok": True}, run_llm=False)
            return
        said = state.get("last_user", "")
        # "okay" / "nope" to "Do you have any questions?" (live 22:27: "نوپس" was not understood, asked 3 times)
        settled = state.get("asked_questions") and (OK_RE.match(said.strip()) or rules.SHORT_NO_RE.match(said.strip()))
        if not (candidate_done(said) or settled):
            # live 2026-12-28 17:27: the model answered a question and hung up in the same reply
            logger.info(f"end_call blocked: candidate has not finished ({state.get('last_user', '')!r})")
            await reply(params, {"ok": False, "error": "Do not end the call: the candidate has not said goodbye "
                                 "and may still have questions. Keep talking with them."}, run_llm=False)
            # live 2026-12-28 21:56: blocked after "okay" with nothing said -> the bot went silent for good
            if not state.get("spoke", lambda: True)():
                again = state.get("asked_questions")
                state["asked_questions"] = True
                await say(params, "Yes, please go ahead." if again else "Do you have any questions for me?")
            return
        state["ending"] = True
        await reply(params, {"ok": True}, run_llm=False)
        await say(params, "Thank you for your time. Goodbye!")
        await params.llm.push_frame(EndWorkerFrame(), FrameDirection.UPSTREAM)

    state["saved"] = saved
    for fn in (get_interview_slots, book_interview, confirm_interview, request_hr_callback, mark_not_interested, end_call):
        llm.register_function(fn.__name__, fn)
