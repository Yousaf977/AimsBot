"""Candidate lookup, open interview days and booking.

Two backends with the same methods:
- CrmBooking talks to the AIMSBOT CRM voice API (/api/voice-calls, header X-Voice-Agent-Key).
- JsonBooking uses data/slots.json and data/bookings.json, for running without the CRM.
"""

from __future__ import annotations

import json
import re
import threading
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import httpx

PK_TZ = ZoneInfo("Asia/Karachi")
TIME_RE = re.compile(r"^\s*(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*$", re.I)


class BookingError(Exception):
    """A problem the agent should explain to the candidate (bad day, bad time, CRM down)."""


class CrmUnreachable(BookingError):
    """No answer from the CRM: the change may or may not have been saved."""


@dataclass
class Candidate:
    candidate_id: str | None
    name: str
    phone: str
    city: str
    role: str
    interview_date: str | None = None  # e.g. "Monday, December 28"
    interview_time: str | None = None  # e.g. "6:00 PM"
    extra: dict[str, Any] = field(default_factory=dict)


def today_pk() -> date:
    return datetime.now(PK_TZ).date()


def parse_clock(text: str) -> tuple[int, int]:
    """'6 pm' / '6:30 PM' -> (18, 30). Raises BookingError if unclear."""
    m = TIME_RE.match(text or "")
    if not m:
        raise BookingError(f"Time '{text}' is not clear. Use a format like 6:30 PM.")
    hour, minute = int(m.group(1)), int(m.group(2) or 0)
    if not (1 <= hour <= 12 and 0 <= minute <= 59):
        raise BookingError(f"Time '{text}' is not a real time.")
    hour = hour % 12 + (12 if m.group(3).lower() == "pm" else 0)
    return hour, minute


def window_bounds(window: str) -> tuple[int, int] | None:
    """'4:00 PM to 11:00 PM' -> (960, 1380) minutes after midnight."""
    parts = re.split(r"\s*(?:to|-|–)\s*", window or "", maxsplit=1)
    if len(parts) != 2:
        return None
    try:
        (h1, m1), (h2, m2) = parse_clock(parts[0]), parse_clock(parts[1])
    except BookingError:
        return None
    return h1 * 60 + m1, h2 * 60 + m2


def bookable(day: date, today: date) -> bool:
    # The CRM reads a weekday name as the NEXT such day, strictly after today,
    # so only tomorrow .. today+7 can be booked unambiguously by name.
    return today < day <= today + timedelta(days=7)


def format_time(hour: int, minute: int) -> str:
    return datetime(2000, 1, 1, hour, minute).strftime("%I:%M %p").lstrip("0")


class _Base:
    """Validation shared by both backends."""

    async def check_slot(self, candidate: Candidate, day_iso: str, time_text: str) -> tuple[date, int, int]:
        return self._check(await self.open_days(candidate), day_iso, time_text)

    def _check(self, slots: dict[str, Any], day_iso: str, time_text: str) -> tuple[date, int, int]:
        offered = {d["date"]: d for d in slots.get("days", [])}
        if day_iso not in offered:
            raise BookingError(f"{day_iso} is not one of the open interview days.")
        hour, minute = parse_clock(time_text)
        bounds = window_bounds(slots.get("interviewWindow", ""))
        if bounds and not (bounds[0] <= hour * 60 + minute <= bounds[1]):
            raise BookingError(f"{time_text} is outside the walk-in window ({slots['interviewWindow']}).")
        return date.fromisoformat(day_iso), hour, minute


class CrmBooking(_Base):
    def __init__(self, base_url: str, api_key: str, timeout: float = 3.5):
        self._client = httpx.AsyncClient(
            base_url=base_url.rstrip("/") + "/api/voice-calls",
            headers={"X-Voice-Agent-Key": api_key},
            timeout=timeout,
        )

    async def close(self) -> None:
        await self._client.aclose()

    async def _call(self, method: str, url: str, **kw) -> dict[str, Any]:
        try:
            r = await self._client.request(method, url, **kw)
        except httpx.HTTPError as e:
            raise CrmUnreachable(f"CRM not reachable: {e.__class__.__name__}") from e
        if r.status_code >= 400:
            try:
                msg = r.json().get("error", r.text)
            except ValueError:
                msg = r.text
            raise BookingError(f"CRM said: {msg}")
        return r.json()

    async def get_candidate(self, candidate_id: str) -> Candidate:
        c = (await self._call("GET", f"/candidates/{candidate_id}"))["candidate"]
        return Candidate(
            candidate_id=c["candidate_id"], name=c["name"], phone=c["phone"], city=c.get("city") or "",
            role=c.get("role") or "", interview_date=c.get("interview_date"), interview_time=c.get("interview_time"),
        )

    async def open_days(self, candidate: Candidate) -> dict[str, Any]:
        data = await self._call("GET", "/slots", params={"city": candidate.city, "role": candidate.role, "days": 8})
        today = today_pk()
        data["days"] = [d for d in data["days"] if bookable(date.fromisoformat(d["date"]), today)]
        return data

    async def book(self, candidate: Candidate, day_iso: str, time_text: str) -> dict[str, Any]:
        if not candidate.candidate_id:
            raise BookingError("No CRM candidate for this call, so nothing can be booked.")
        slots = await self.open_days(candidate)
        day, hour, minute = self._check(slots, day_iso, time_text)
        requested = f"{day.strftime('%A')} {format_time(hour, minute)}"
        result = await self._call(
            "POST", f"/{candidate.candidate_id}/outcome",
            json={"outcome": "RESCHEDULE_REQUESTED", "requestedDateTime": requested,
                  "notes": f"Booked by the AI voice assistant: {requested}"},
        )
        return result.get("rescheduledTo") or {"interview_date": day.strftime("%A, %B %d"), "interview_time": format_time(hour, minute)}

    async def confirm(self, candidate: Candidate, notes: str = "") -> None:
        if candidate.candidate_id:
            await self._call("POST", f"/{candidate.candidate_id}/outcome",
                             json={"outcome": "CONFIRMED", "notes": notes or "Confirmed on the AI voice call"})

    async def hr_callback(self, candidate: Candidate, reason: str) -> None:
        if candidate.candidate_id:
            await self._call("POST", f"/{candidate.candidate_id}/outcome",
                             json={"outcome": "FOLLOWUP_NEEDED", "notes": f"HR callback requested: {reason}"[:500]})

    async def not_interested(self, candidate: Candidate, reason: str) -> None:
        if candidate.candidate_id:
            await self._call("POST", f"/{candidate.candidate_id}/outcome",
                             json={"outcome": "NOT_INTERESTED", "notes": reason[:500]})


class JsonBooking(_Base):
    """slots.json: {"interviewWindow": "4:00 PM to 11:00 PM", "closed_weekdays": [6], "per_day": 80}"""

    _lock = threading.Lock()

    def __init__(self, data_dir: Path):
        self.dir = data_dir
        self.dir.mkdir(parents=True, exist_ok=True)
        self.slots_file = self.dir / "slots.json"
        self.bookings_file = self.dir / "bookings.json"
        if not self.slots_file.exists():
            self.slots_file.write_text(json.dumps(
                {"interviewWindow": "4:00 PM to 11:00 PM", "closed_weekdays": [6], "per_day": 80}, indent=2))

    async def close(self) -> None:
        return None

    def _bookings(self) -> list[dict[str, Any]]:
        return json.loads(self.bookings_file.read_text("utf-8")) if self.bookings_file.exists() else []

    async def get_candidate(self, candidate_id: str) -> Candidate:
        raise BookingError("JSON mode has no candidate list; use the demo candidate.")

    async def open_days(self, candidate: Candidate) -> dict[str, Any]:
        cfg = json.loads(self.slots_file.read_text("utf-8"))
        taken: dict[str, int] = {}
        for b in self._bookings():
            taken[b["date"]] = taken.get(b["date"], 0) + 1
        today, days = today_pk(), []
        for i in range(1, 8):
            d = today + timedelta(days=i)
            # weekday(): Monday=0 .. Sunday=6; first Saturday of the month is a holiday.
            if d.weekday() in cfg.get("closed_weekdays", [6]) or (d.weekday() == 5 and d.day <= 7):
                continue
            left = cfg.get("per_day", 80) - taken.get(d.isoformat(), 0)
            if left > 0:
                days.append({"date": d.isoformat(), "label": d.strftime("%A, %B %d").replace(" 0", " "), "remaining": left})
        return {"city": candidate.city, "interviewWindow": cfg["interviewWindow"], "days": days}

    async def book(self, candidate: Candidate, day_iso: str, time_text: str) -> dict[str, Any]:
        day, hour, minute = self._check(await self.open_days(candidate), day_iso, time_text)
        row = {"name": candidate.name, "phone": candidate.phone, "city": candidate.city, "role": candidate.role,
               "date": day.isoformat(), "time": format_time(hour, minute), "booked_at": datetime.now(PK_TZ).isoformat()}
        with self._lock:
            rows = self._bookings()
            rows.append(row)
            self.bookings_file.write_text(json.dumps(rows, indent=2, ensure_ascii=False), "utf-8")
        return {"interview_date": day.strftime("%A, %B %d").replace(" 0", " "), "interview_time": row["time"]}

    async def confirm(self, candidate: Candidate, notes: str = "") -> None:
        return None

    async def hr_callback(self, candidate: Candidate, reason: str) -> None:
        with self._lock:
            path = self.dir / "hr_callbacks.json"
            rows = json.loads(path.read_text("utf-8")) if path.exists() else []
            rows.append({"name": candidate.name, "phone": candidate.phone, "reason": reason,
                         "at": datetime.now(PK_TZ).isoformat()})
            path.write_text(json.dumps(rows, indent=2, ensure_ascii=False), "utf-8")

    async def not_interested(self, candidate: Candidate, reason: str) -> None:
        await self.hr_callback(candidate, f"Not interested: {reason}")
