"""Hard rules in plain code (no AI): what counts as a clear yes, whether a time was really agreed, whether a
"your interview is booked" sentence is true, and ready answers for the most common questions."""

from __future__ import annotations

import re
from datetime import date
from typing import Any

from .speakable import number_words

YES_RE = re.compile(
    r"(?<!\w)(haan|han|haa|ji|jee|yes|yeah|yep|yup|sure|right|correct|perfect|fine|done|ok|okay|bilkul|sahi|theek|thik|zaroor|"
    r"confirm|a+ ?ja ?un?ga|a+ ?ja ?un?gi|aa?unga|aa?ungi|i will|i can|"
    r"ہاں|ہا|جی|بالکل|بلکل|صحیح|سہی|درست|ٹھیک|اوکے|اوکی|یس|یپ|یاہ|شیور|شیر|پرفیکٹ|ضرور|کنفرم|آ ?جاؤں|آ ?جاوں|آجائوں|آؤں گ|"
    r"हाँ|हां|जी|ठीक|बिल्कुल)(?!\w)", re.I)
NO_RE = re.compile(r"(?<!\w)(no|nope|not|nahi|nahin|nai|cancel|change|don'?t|can'?t|نہیں|نہی|نئیں|نوپ|نوپس|نو(?!\s*بج)|مت|"
                   r"چینج|کینسل|नहीं)(?!\w)", re.I)
QUESTION_RE = re.compile(r"[?؟]|(?<!\w)(کیا|کون|کب|کہاں|کتن\w*|کیسے|کیوں|kya|kon|kaun|kab|kahan|kitn\w*|kaise|kyun|"
                         r"what|when|where|how|which|why)(?!\w)", re.I)
SPEAK_RE = re.compile(r"(?<!\w)(bol\w*|sun\w*|speak|hello|بول\w*|سن\w*|ہیلو)(?!\w)", re.I)  # "haan bolo" is not an agreement
# A bare "no" in answer to "Do you have any questions?", also as Whisper spells it.
SHORT_NO_RE = re.compile(r"^\W*((no|nope|nops|nah|nahi|nahin|nai|na|نو|نوپ|نوپس|نہیں|نہی|نئیں|نا|نہ|نم|بس|bas|नहीं)\W*){1,3}$", re.I)
TIME_CUE_RE = re.compile(
    r"(بجے|بج|baje|bajy|\bp\.? ?m\b|پی ایم|بی ام|بی ایم|o'? ?clock|کلوک|کلاک|شام|رات|شامی|evening|"
    r"(?<!\d)\d{1,2}:\d{2}|(?<!\d)(4|5|6|7|8|9|10|11)(?!\d)|"
    r"(?<!\w)(four|five|six|seven|eight|nine|ten|eleven|چار|پانچ|چھ|چھے|سات|آٹھ|دس|گیارہ|فائیو|سکس|سیون|ایٹ|نائن)(?!\w))", re.I)
CLOCK_RE = re.compile(r"(?<![\d:])(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s?m\b", re.I)
CLAIM_RE = re.compile(r"\binterview\b[^.?!]*\b(booked|confirmed|scheduled|rescheduled|set|fixed|changed|moved)\b|"
                      r"\b(booked|confirmed|scheduled|rescheduled|changed|moved)\b[^.?!]*\binterview\b", re.I)


# Day names as Whisper writes them -> English, so the AI never has to guess ("منڈے" was once read as Tuesday).
DAY_WORDS = [(re.compile(rf"(?<!\w)({rx})(?!\w)", re.I), day) for day, rx in {
    "Monday": r"منڈے|مندے|پیر(?= کو| والے| کے دن)|somwar", "Tuesday": r"ٹیوزڈے|ٹیوز ڈے|تیوز ڈی|تیوزڈے|منگل|mangal",
    "Wednesday": r"ونزڈے|وینزڈے|ویڈنیزڈے|بدھ|budh", "Thursday": r"تھرسڈے|تھرزڈے|جمعرات|jumerat|jumeraat",
    "Friday": r"فرائیڈے|فرائڈے|جمعہ|جمعے|jumma", "Saturday": r"سیٹرڈے|سیچرڈے|سیچوٹیٹ|سیچی|سیچا دی|ہفتہ(?= کو)|ہفتے(?= کو| والے)",
    "Sunday": r"سنڈے|اتوار|itwar"}.items()]


def english_days(text: str) -> str:
    for rx, day in DAY_WORDS:
        text = rx.sub(day, text)
    return text


_HOURS = {"ایک": 1, "دو": 2, "تین": 3, "چار": 4, "پانچ": 5, "چھ": 6, "چھے": 6, "چھہ": 6, "سات": 7, "آٹھ": 8, "نو": 9, "دس": 10, "گیارہ": 11, "بارہ": 12,
          "char": 4, "chaar": 4, "paanch": 5, "panch": 5, "chay": 6, "chhe": 6, "che": 6, "saat": 7, "aath": 8, "nau": 9, "das": 10, "gyarah": 11,
          "فائیو": 5, "فور": 4, "سکس": 6, "سیون": 7, "ایٹ": 8, "نائن": 9, "ٹین": 10}
_SPOKEN_TIME = re.compile(r"(?<!\w)(?:(ساڑھے|saadhe|sadhe|sarhe|سوا|sawa|پونے|paune|pone)\s+)?(\d{1,2}(?::\d{2})?|" +
                          "|".join(sorted(_HOURS, key=len, reverse=True)) +
                          r")\s*(بجے|بج|baje|bajay|bajy|او کلوک|او کلاک|o'? ?clock|پی ایم|بی ام|بی ایم)(?!\w)", re.I)


def english_times(text: str) -> str:
    """"شام ساڑھے چھ بجے" -> "شام 6:30 PM". Interviews are in the evening, so it is PM unless they say morning."""
    morning = re.search(r"صبح|subah|morning", text, re.I)

    def fix(m: re.Match) -> str:
        part, num = (m.group(1) or "").lower(), m.group(2).lower()
        h, _, mins = num.partition(":")
        hour = _HOURS.get(num) or (int(h) if h.isdigit() else 0)
        total = hour * 60 + int(mins or 0) + (30 if part[:2] in ("سا", "sa") and part not in ("sawa",) else 15 if part in ("سوا", "sawa") else -15 if part else 0)
        if not 1 <= hour <= 12:
            return m.group(0)
        h12 = (total // 60 - 1) % 12 + 1
        return f"{h12}:{total % 60:02d} {'AM' if morning else 'PM'}"
    return _SPOKEN_TIME.sub(fix, text)


_DATE_NUM = {w: n for n, ws in {
    1: "یکم|پہلی|pehli", 2: "دو|do", 3: "تین|teen", 4: "چار|char|chaar", 5: "پانچ|panch|paanch", 6: "چھ|چھے|chay|chhe", 7: "سات|saat",
    8: "آٹھ|aath", 9: "نو|nau", 10: "دس|das", 11: "گیارہ|gyarah", 12: "بارہ|barah", 13: "تیرہ|terah", 14: "چودہ|chaudah",
    15: "پندرہ|pandrah", 16: "سولہ|solah", 17: "سترہ|satrah", 18: "اٹھارہ|atharah", 19: "انیس|unnees", 20: "بیس|bees",
    21: "اکیس|ikkees", 22: "بائیس|bais|baees", 23: "تئیس|تیئس|teis", 24: "چوبیس|chaubees|chobees", 25: "پچیس|pachees|pachis",
    26: "چھبیس|chabbees|chabees", 27: "ستائیس|sattais", 28: "اٹھائیس|athais|athaees", 29: "انتیس|untees|untis", 30: "تیس|tees|tis",
    31: "اکتیس|ikattees|iktees"}.items() for w in ws.split("|")}
_MONTHS = {"January": "جنوری|january|janwari", "February": "فروری|february|farwari", "March": "مارچ|march", "April": "اپریل|april",
           "May": "مئی|may", "June": "جون|june", "July": "جولائی|july", "August": "اگست|august", "September": "ستمبر|september",
           "October": "اکتوبر|october", "November": "نومبر|november", "December": "دسمبر|دیسمبر|دیسیمبر|december"}
_SPOKEN_DATE = re.compile(r"(?<!\w)(\d{1,2}|" + "|".join(sorted(_DATE_NUM, key=len, reverse=True)) + r")\s+(?:(تاریخ|tareekh|tarikh)|(" +
                          "|".join(_MONTHS.values()) + r"))(?!\w)", re.I)


def english_dates(text: str) -> str:
    """"تیس دسمبر" -> "December 30", "اکتیس تاریخ" -> "date 31". A number alone stays: it may be a time."""
    def fix(m: re.Match) -> str:
        num = m.group(1).lower()
        n = int(num) if num.isdigit() else _DATE_NUM[num]
        if not 1 <= n <= 31:
            return m.group(0)
        month = next((en for en, rx in _MONTHS.items() if m.group(3) and re.fullmatch(rx, m.group(3), re.I)), "date")
        return f"{month} {n}"
    return _SPOKEN_DATE.sub(fix, text)


def normalise(text: str) -> str:
    """What the AI is given instead of the raw transcript: days, dates and clock times in plain English."""
    return english_times(english_dates(english_days(text)))


_URDU_WORD = r"(urdu|اردو|उर्दू)"
_ENGLISH_WORD = r"(english|angrezi|انگلش|انگریزی|انگلیش|انگلیسی)"
_NOT_UNDERSTAND = r"(nahi\w* (samajh|aati)|samajh nahi|don'?t understand|can'?t understand|نہیں سمجھ|سمجھ نہیں|نہیں آتی|نہیں آ ?رہی)"
WANTS_URDU_RE = re.compile(rf"(?<!\w){_URDU_WORD}(?!\w).{{0,30}}(jawab|baat|bol|bata|mein|main|speak|talk|please|جواب|بات|بول|بتا|میں|پلیز)|"
                           rf"\b(in|speak) urdu|{_ENGLISH_WORD}.{{0,25}}{_NOT_UNDERSTAND}|{_NOT_UNDERSTAND}.{{0,25}}{_ENGLISH_WORD}", re.I)
WANTS_ENGLISH_RE = re.compile(r"(in|speak) english|(english|انگلش|انگریزی|انگلیش) (mein|main|me|میں) (baat|bol|jawab|bata|بات|بول|جواب|بتا)", re.I)
URDU_NOTE = ("\n(Answer in Urdu script, 1 or 2 short sentences, the way a polite Pakistani HR lady talks on the phone. Everyday words: "
             "سیلری، ٹائمنگ، آفس، انٹرویو. انٹرویو is masculine: آپ کا انٹرویو. Times like: شام 6 بجے. Nothing on a phone call is "
             "\"اوپر\" or written. No شکریہ at the end of an answer.)")


def wants_urdu(text: str, now: bool = False) -> bool:
    """Sticky: once they ask for Urdu or say they do not understand English, it stays Urdu until they ask for English."""
    if WANTS_URDU_RE.search(text or ""):
        return True
    return now and not WANTS_ENGLISH_RE.search(text or "")


def times_in(text: str) -> set[tuple[int, int]]:
    """Every clock time in an English sentence, as (hour, minute) in 24-hour form."""
    return {(int(h) % 12 + (12 if ap.lower() == "p" else 0), int(m or 0)) for h, m, ap in CLOCK_RE.findall(text or "")}


def clear_yes(text: str) -> bool:
    t = text or ""
    return bool(YES_RE.search(t)) and not (NO_RE.search(t) or QUESTION_RE.search(t) or SPEAK_RE.search(t))


def day_in(text: str, day: date) -> bool:
    return bool(re.search(rf"\b{day:%A}\b|\b{day.day}(st|nd|rd|th)?\b(?!:)", CLOCK_RE.sub(" ", text or ""), re.I))


SYSTEM_ASK_RE = re.compile(r"^(So, |Sorry, is |What time can you come on |Can you come on .* Please say yes or no|یعنی )")


def second_question(text: str, said: list[str]) -> bool:
    """One question at a time: true for a question when this reply already asked one (the system's own lines may)."""
    return text.rstrip().endswith(("?", "؟")) and not SYSTEM_ASK_RE.match(text.strip()) and \
        any(t.rstrip().endswith(("?", "؟")) for t in said if t)


def agreed(state: dict[str, Any], day: date, clock: tuple[int, int]) -> bool:
    """True only if our last line named exactly this day and time, and the candidate answered it with a clear yes."""
    # "Yes, yes." and "6 PM." can come as two turns (live 2026-12-30): everything since our last line counts together.
    lines = [normalise(t) for t in (state.get("since_bot") or [state.get("last_user", "")])]
    if not any(clear_yes(t) for t in lines) or any(NO_RE.search(t) or times_in(t) - {clock} for t in lines):
        return False
    last = normalise(state.get("last_bot", ""))  # our read-back may be in Urdu
    said = times_in(last)
    if said:
        return said == {clock} and day_in(last, day)
    return state.get("proposed") == (day.isoformat(), clock)  # our read-back was cut off by their "yes"


def time_was_discussed(state: dict[str, Any], clock: tuple[int, int]) -> bool:
    return clock in times_in(normalise(state.get("last_bot", ""))) or any(TIME_CUE_RE.search(t) for t in state.get("user_lines", [])[-4:])


def asked_time(state: dict[str, Any]) -> set[tuple[int, int]]:
    """The time the candidate named in their last line, if they named exactly one."""
    t = times_in(english_times(state.get("last_user", "")))
    return t if len(t) == 1 else set()


def same_slot(interview_date: str | None, interview_time: str | None, day: date, clock: tuple[int, int]) -> bool:
    return bool(interview_date) and day_in(interview_date, day) and clock in times_in(interview_time or "")


def true_claim(text: str, saved: tuple[str, str] | None) -> str:
    """A sentence saying the interview is booked is spoken only if the CRM really holds that booking."""
    if not (saved and saved[0]) and "؟" not in text and "انٹرویو" in text and re.search(r"(بک|کنفرم|طے)[^۔]{0,12}(ہے|گیا|گئی|دیا)", text):
        return "آپ انٹرویو کے لیے کس دن اور کس وقت آ سکتے ہیں؟"
    if "?" in text or not CLAIM_RE.search(text) or re.search(r"\b(not|no|never|if|once|after|before)\b|n't", text, re.I):
        return text
    if not saved or not saved[0]:
        return "Which day and time can you come for the interview?"
    said = times_in(text)
    if said and said != times_in(saved[1]):
        return f"Your interview is booked for {saved[0]} at {saved[1]}."
    return text


class ReadyAnswers:
    """Answers for the most asked questions, taken from company_faq.md, so they cost no AI quota and no waiting."""

    OTHER_CITY = {"faisalabad": r"faisalabad|فیصل ?آباد", "lahore": r"lahore|لاہور|لہور", "islamabad": r"islamabad|اسلام ?آباد"}
    TOPICS = {
        "salary": r"salary|sallary|selary|tankhwa|tankhuwa|سیلری|سیلیری|سلری|تنخواہ|सैलरी",
        "hours": r"timing|timings|shift|ٹائمنگ|ٹائمنگز|شفٹ|टाइमिंग",
        "address": r"address|location|ایڈریس|ایڈرس|لوکیشن|(office|آفس|اوفیس|افس).{0,12}(kahan|kidhar|where|کہاں|کدھر)|where.{0,15}office",
        "off": r"holiday|holidays|chutti|chhutti|days? off|off day|چھٹی|چھٹیاں|ہالیڈے|ڈیز.{0,6}آف|days کو آف",
    }
    # Anything that makes the question more than the plain fact goes to the AI.
    MORE_RE = re.compile(r"interview|انٹرویو|kam |کم |zyada|زیادہ|barh|بڑھ|low|more|increase|negotia|bonus|بونس|kyun|کیوں|why|change|چینج|"
                         r"cut|deduct|late|لیٹ|female|night|نائٹ|flexible|half|probation|leave|لیو|ملے|milegi kab|when|کب", re.I)

    def __init__(self, faq: str, city: str, role: str):
        self.city, self.answers = (city or "").strip().lower(), {}
        for line in faq.splitlines():
            cells = [c.strip() for c in line.strip().strip("|").split("|")]
            if line.startswith("|") and len(cells) == 4 and cells[0].lower() == self.city and cells[1].lower() == (role or "").lower():
                m = re.search(r"([\d,]+)", cells[2])
                if m:
                    self.answers["salary"] = f"The starting salary is {number_words(int(m.group(1).replace(',', '')))} rupees per month."
                self.answers["hours"] = f"The working hours are {cells[3]}."
            m = re.match(rf"-\s*{re.escape(city or '?')}:\s*(.+?)\.\s*(Landline|$)", line, re.I)
            if m:
                self.address = m.group(1)
                self.answers["address"] = f"Our {city} office is at {self.address}."
        m = re.search(r"-\s*(Sunday is off\.[^\n]*)", faq)
        if m:
            self.answers["off"] = " ".join(re.split(r"(?<=\.)\s+", m.group(1))[:2])

    address = ""

    def match(self, text: str, last_bot: str = "") -> str | None:
        t = (text or "").strip()
        if not t or len(t.split()) > 11 or self.MORE_RE.search(t):
            return None
        if any(re.search(rx, t, re.I) for c, rx in self.OTHER_CITY.items() if c != self.city):
            return None
        topics = [k for k, rx in self.TOPICS.items() if re.search(rx, t, re.I)]
        if len(topics) != 1:
            return None
        if topics[0] == "hours" and re.search(r"what time|which time|at that time|\btime\b[^.?]*\?", last_bot, re.I):
            return None  # we were talking about the interview time
        if NO_RE.search(t) or TIME_CUE_RE.search(t):
            return None
        return self.answers.get(topics[0])
