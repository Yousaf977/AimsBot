"""Offline checks of the agent's hard rules: no internet, no GPU, a few seconds.

Run (Git Bash, from hr-voice-agent):
    C:/Users/Operations/aimsbot-voice-envs/agent/Scripts/python.exe tests/test_rules.py

Every case comes from a real call or a scenario we decided on. Add a line whenever a live call shows a new mistake,
so a later change can never bring it back unnoticed.
"""

from __future__ import annotations

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from agent.call import BACK_RE, HOLD_RE, JOB_WORD_RE, SIDE_CUE_RE, SILENT_RE, TO_US_RE  # noqa: E402
from agent.metrics import is_false_barge_in  # noqa: E402
from agent.prompts import LINES  # noqa: E402
from agent.speakable import speakable  # noqa: E402
from agent.tools import NOT_INTERESTED_RE, YES_RE, candidate_done  # noqa: E402
from agent.tts import ANYTHING_ELSE_RE, VoiceTTSService  # noqa: E402

FAILED: list[str] = []


def check(name: str, got, want) -> None:
    if got != want:
        FAILED.append(f"{name}: got {got!r}, want {want!r}")


# --- ending the call (live 2026-12-28 17:27: answered a question and hung up) -----------------------------------
for text, want in [
    ("نب، میں پوچھوں کون کون سے days کو آف ہوتے ہیں؟", False),   # a question: never end
    ("ہاں، میں آجائوں گا۔", False),
    ("جی کر سکتے ہیں۔", False),
    ("kya timing hai", False),
    ("اچھا ٹھیک ہے، اوکر آپ اس۔", False),                       # live 20:55, blocked correctly
    ("نہیں بس شکریہ", True),
    ("ok bye", True),
    ("اللہ حافظ", True),
    ("no thanks, that is all", True),
    ("no, nothing else", True),
]:
    check(f"candidate_done({text!r})", candidate_done(text), want)

# --- not interested (live 2026-12-28 20:55: a garbled line closed the lead) --------------------------------------
for text, want in [
    ("مجھے آپ کو دیکھنا نہیں کرتا ہے۔", False),   # garbled transcript: must ask first
    ("نہیں نہیں انٹرسٹڈ ہوں", False),           # "I AM interested"
    ("نہیں مجھے یہ جاب نہیں چاہیے", True),
    ("I am not interested", True),
    ("mujhe nahi karni ye job", True),
]:
    check(f"NOT_INTERESTED_RE({text!r})", bool(NOT_INTERESTED_RE.search(text)), want)
for text, want in [("جی ہاں", True), ("ji", True), ("نہیں", False)]:
    check(f"YES_RE({text!r})", bool(YES_RE.search(text)), want)

# --- side talk and hold -------------------------------------------------------------------------------------------
check("side cue: mother", bool(SIDE_CUE_RE.search("امی میں فون پر ہوں")), True)
check("job word wins", bool(JOB_WORD_RE.search("ابو میرا انٹرویو ہے")), True)
check("hold: ek minute", bool(HOLD_RE.search("ایک منٹ")), True)
check("hold: wait", bool(HOLD_RE.search("one second please")), True)
for text in ["ہا بولو", "جی بولیں", "hello", "haan bolo"]:   # live 21:14: these were wrongly met with silence
    check(f"back to us ({text!r})", bool(BACK_RE.search(text)), True)
check("to us: kya hua", bool(TO_US_RE.search("Arey bhai hua kya hai?")), True)
check("silent marker", bool(SILENT_RE.search("paid holiday. [silent]")), True)

# --- false interruptions (backchannels while the bot talks) -------------------------------------------------------
for text, want in [("", True), ("ji", True), ("hmm", True), ("اچھا", True), ("جی جی", True), ("ٹھیک ہے", True),
                   ("ok", True), ("salary kitni hai?", False), ("ایک منٹ رکیں", False), ("نہیں", False)]:
    check(f"is_false_barge_in({text!r})", is_false_barge_in(text), want)

# --- what is spoken ------------------------------------------------------------------------------------------------
check("greeting has no 'AI'", "AI" in LINES["greeting"]["en"].split(), False)
check("clean: silent dropped", VoiceTTSService.clean_spoken("Sunday is off. [silent]"), "Sunday is off.")
check("clean: tool text dropped", VoiceTTSService.clean_spoken('Sure. request_hr_callback({"a":1})'), "Sure.")
check("clean: brackets kept", VoiceTTSService.clean_spoken("Monday (December 28)."), "Monday (December 28).")
sp = speakable("Your interview is at 6:30 PM on December 25. Salary 40,000. Bring your CNIC.")
for part in ["six thirty", "twenty fifth", "forty thousand", "C N I C"]:
    check(f"speakable has {part!r}", part in sp, True)

for text, want in [("Anything else?", True), ("Is there anything else I can help you with?", True),
                   ("Do you have any other questions?", True), ("Which day works for you?", False),
                   ("Can you come at that time?", False)]:
    check(f"ANYTHING_ELSE_RE({text!r})", bool(ANYTHING_ELSE_RE.match(text)), want)


# --- a blocked end_call never leaves dead air (live 2026-12-28 21:56) ------------------------------------------------
def run_end_call(said: str, spoke: bool, asked: bool = False):
    import asyncio
    from types import SimpleNamespace
    from agent import tools

    fns, frames = {}, []

    async def push(frame, *_):
        frames.append(type(frame).__name__ + ":" + str(getattr(frame, "text", "")))

    async def done(*_a, **_k):
        pass

    llm = SimpleNamespace(register_function=lambda n, f: fns.__setitem__(n, f), push_frame=push)
    state = {"last_user": said, "spoke": lambda: spoke, "asked_questions": asked}
    tools.register(llm, None, {}, SimpleNamespace(write=lambda *a, **k: None), state)
    asyncio.run(fns["end_call"](SimpleNamespace(function_name="end_call", arguments={"goodbye": "Goodbye!"}, llm=llm,
                                                result_callback=done)))
    return frames, bool(state.get("ending"))


ASK = ["TTSSpeakFrame:Do you have any questions for me?"]
check("okay, nothing said: asks", run_end_call("اوکے۔", False), (ASK, False))
check("answer already spoken: no extra line", run_end_call("days کون سے ہیں؟", True), ([], False))
check("okay after being asked: ends", run_end_call("اوکے۔", False, True)[1], True)
check("yes after being asked: stays open", run_end_call("جی", False, True), (["TTSSpeakFrame:Yes, please go ahead."], False))
for no in ["نم۔", "نوپس۔", "نہیں۔", "nope", "no"]:  # live 22:27
    check(f"no questions ({no!r}): ends", run_end_call(no, False, True)[1], True)
check("goodbye: ends", run_end_call("اللہ حافظ", False)[1], True)

# --- booking: only the agreed day and time, only on a clear yes, only what the CRM saved (live 2026-12-28 22:26) ------
import asyncio  # noqa: E402
from datetime import date, timedelta  # noqa: E402
from types import SimpleNamespace  # noqa: E402

from agent import rules, tools  # noqa: E402
from agent.booking import Candidate, CrmUnreachable, _Base, today_pk  # noqa: E402

for text, want in [("ہاں، بالکل۔", True), ("جی", True), ("یپ۔", True), ("یا شیر۔", True), ("اوکے", True), ("ہاں، میں آجائوں گا۔", True),
                   ("yes sure", True), ("ہمم، ہمم۔", False), ("ہم", False), ("نہیں", False), ("ہا بولو", False), ("جی کیا؟", False),
                   ("نو تھرٹی پرسٹ ویل بی پرفیکٹ فور می۔", False), ("not okay", False), ("موسم اچھا", False)]:
    check(f"clear_yes({text!r})", rules.clear_yes(text), want)

DAY = next(d for d in (today_pk() + timedelta(days=n) for n in range(2, 8)) if d.weekday() != 6)
DAY_TXT = f"{DAY:%A}, {DAY:%B} {DAY.day}"


class FakeCrm(_Base):
    """fail: '' | 'saved' (answers too late but saved it) | 'lost' (first try lost) | 'down'"""

    def __init__(self, fail=""):
        self.fail, self.saved, self.posts, self.confirms = fail, None, 0, 0

    async def open_days(self, _c):
        return {"interviewWindow": "4:00 PM to 11:00 PM", "days": [{"date": DAY.isoformat()}]}

    async def get_candidate(self, _i):
        d = self.saved or (None, None)
        return Candidate("1", "Ali", "+92", "Faisalabad", "BSE", d[0], d[1])

    async def book(self, _c, _d, t):
        self.posts += 1
        if self.fail == "down" or (self.fail == "lost" and self.posts == 1):
            raise CrmUnreachable("CRM not reachable: ReadTimeout")
        self.saved = (DAY_TXT, t)
        if self.fail == "saved":
            raise CrmUnreachable("CRM not reachable: ReadTimeout")
        return {"interview_date": DAY_TXT, "interview_time": t}

    async def confirm(self, _c):
        self.confirms += 1


def run_tool(name, state, crm, cand=None, **args):
    fns, said, results = {}, [], []

    async def push(frame, *_):
        said.append(getattr(frame, "text", ""))

    async def done(result, **_k):
        results.append(result)

    llm = SimpleNamespace(register_function=lambda n, f: fns.__setitem__(n, f), push_frame=push)
    cand = cand or Candidate("1", "Ali", "+92", "Faisalabad", "BSE")
    tools.register(llm, crm, cand, SimpleNamespace(write=lambda *a, **k: None), state)
    asyncio.run(fns[name](SimpleNamespace(function_name=name, arguments=args, llm=llm, result_callback=done)))
    return " ".join(said), results[-1]


SLOT = {"date": DAY.isoformat(), "weekday": f"{DAY:%A}", "time": "6:30 PM"}
crm, st = FakeCrm(), {"last_user": "یپ۔", "user_lines": ["31 سال کو آ سکتے ہیں۔", "یپ۔"], "last_bot": f"{DAY_TXT} works. Can you confirm you will come that day?"}
check("invented time: asks the time", (run_tool("book_interview", st, crm, **SLOT)[0], crm.posts), (f"What time can you come on {DAY_TXT}?", 0))
crm, st = FakeCrm(), {"last_user": "ساڑھے چھ بجے", "user_lines": ["ساڑھے چھ بجے"], "last_bot": f"What time can you come on {DAY_TXT}?"}
read = f"So, {DAY_TXT} at 6:30 PM. Is that right?"
check("time given: read back, not booked", (run_tool("book_interview", st, crm, **SLOT)[0], crm.posts), (read, 0))
st.update(last_bot=read, last_user="ہمم")
check("unclear: asked again", ("yes or no" in run_tool("book_interview", st, crm, **SLOT)[0], crm.posts), (True, 0))
st.update(last_bot=read, last_user="ہاں")
said, _ = run_tool("book_interview", st, crm, **SLOT)
check("clear yes: booked and told the truth", (crm.posts, f"booked for {DAY_TXT} at 6:30 PM" in said), (1, True))
check("yes to 7 PM never books 6:30", run_tool("book_interview", {"last_user": "ہاں", "last_bot": f"Would 7:00 PM on {DAY_TXT} work?", "proposed": (DAY.isoformat(), (18, 30)), "user_lines": ["ہاں"]}, FakeCrm(), **SLOT)[1]["ok"], False)
for fail, posts in [("saved", 1), ("lost", 2)]:
    crm = FakeCrm(fail)
    said, res = run_tool("book_interview", {"last_user": "ہاں", "last_bot": read}, crm, **SLOT)
    check(f"CRM {fail}: booked once, correct", (res["ok"], crm.posts, "6:30 PM" in said), (True, posts, True))
said, res = run_tool("book_interview", {"last_user": "ہاں", "last_bot": read}, FakeCrm("down"), **SLOT)
check("CRM down: never says booked", (res["ok"], said), (False, ""))
check("outside the window", run_tool("book_interview", {"last_user": "ہاں"}, FakeCrm(), **{**SLOT, "time": "2:00 PM"})[1]["ok"], False)

wrong = run_tool("book_interview", {"last_user": "ہاں"}, FakeCrm(), **{**SLOT, "date": (DAY + timedelta(days=1)).isoformat()})[1]
check("wrong date for the weekday: gives the right one", (wrong["ok"], DAY.isoformat() in wrong["error"]), (False, True))
crm = FakeCrm()
check("confirm with nothing booked", (run_tool("confirm_interview", {"last_user": "ہاں"}, crm)[1]["ok"], crm.confirms), (False, 0))
had = Candidate("1", "Ali", "+92", "Faisalabad", "BSE", DAY_TXT, "6:30 PM")
check("confirm a different time", (run_tool("confirm_interview", {"last_user": "ہاں", "last_bot": "Would 7:00 PM work?"}, crm, had)[1]["ok"], crm.confirms), (False, 0))
said, res = run_tool("confirm_interview", {"last_user": "جی آ جاؤں گا", "last_bot": "Can you come at that time?"}, crm, had)
check("confirm the saved time", (res["ok"], f"confirmed for {DAY_TXT} at 6:30 PM" in said), (True, True))

saved = ("Thursday, December 31", "6:30 PM")
for text, have, want in [
    ("Your interview is confirmed for Thursday, December 31 at 7:00 PM.", saved, "Your interview is booked for Thursday, December 31 at 6:30 PM."),
    ("Your interview is confirmed for Thursday at 7:00 PM.", None, "Which day and time can you come for the interview?"),
    ("You have an interview booked for Thursday, December 31 at 6:30 PM.", saved, None),
    ("Increments are discussed in the interview.", None, None),
    ("Your interview is not booked yet.", None, None),
]:
    check(f"true_claim({text!r}, {have})", rules.true_claim(text, have), want or text)

for text, want in [("منڈے کو شام چھے بجے", "Monday کو شام چھے بجے"), ("تیوز ڈی۔", "Tuesday۔"), ("سیچی 26", "Saturday 26"),
                   ("میرے پیر میں درد ہے", "میرے پیر میں درد ہے"), ("پیر کو", "Monday کو")]:
    check(f"english_days({text!r})", rules.english_days(text), want)

for text, want in [("شام چھے بجے", {(18, 0)}), ("ساڑھے چھ بجے", {(18, 30)}), ("سوا پانچ بجے", {(17, 15)}), ("پونے سات بجے", {(18, 45)}),
                   ("saat baje", {(19, 0)}), ("سیون او کلوک", {(19, 0)}), ("5 بی ام", {(17, 0)}), ("sadhe 5 baje", {(17, 30)}), ("31 دسمبر", set())]:
    check(f"spoken time {text!r}", rules.times_in(rules.english_times(text)), want)
said, _ = run_tool("book_interview", {"last_user": "شام چھے بجے", "last_bot": "What time can you come?"}, FakeCrm(), **SLOT)
for text, want in [("میں تیس دسمبر بدھ کو آ سکتا ہوں۔", "میں December 30 Wednesday کو آ سکتا ہوں۔"), ("اکتیس تاریخ کو", "date 31 کو"),
                   ("main tees december ko aa jaunga", "main December 30 ko aa jaunga"), ("26 دیسیمبر", "December 26"),
                   ("شام چھے بجے", "شام 6:00 PM"), ("تیس دسمبر شام چھ بجے", "December 30 شام 6:00 PM"), ("انتیس دسمبر", "December 29"),
                   ("دو سوال ہیں", "دو سوال ہیں"), ("تیس ہزار سیلری", "تیس ہزار سیلری"), ("I may come at 5", "I may come at 5")]:
    check(f"normalise({text!r})", rules.normalise(text), want)
check("bye bye in Urdu letters ends", candidate_done("سب کچھ جانتے ہیں۔ بائی بائی۔"), True)
from types import SimpleNamespace as _NS  # noqa: E402
from agent.stt_multi import is_english  # noqa: E402


def _heard(text, lang, lp):
    return _NS(text=text, language=lang, segments=[{"avg_logprob": lp}])


for text, lang, lp, other, want in [("Yes, I am interested.", "English", -0.17, -0.55, True), ("I think so. It will be 8 o'clock.", "English", -0.18, -0.72, True),
                                    ("G.", "English", -0.68, -0.5, False), ("Huh.", "English", -0.45, -0.6, False), ("Теке.", "Russian", -0.6, -0.7, False),
                                    ("हाँ कर सकते हैं", "Hindi", -0.05, -0.5, False), ("Yes I can", "English", -0.7, -0.6, False)]:
    check(f"is_english({text!r}, {lp})", is_english(_heard(text, lang, lp), other), want)
for text, now, want in [("اچھا آپ مجھے اردو میں جواب دے سکتے ہیں میں نہیں سمجھ رہا انگلیش", False, True), ("Urdu mein baat karein", False, True),
                        ("mujhe english samajh nahi aati", False, True), ("سیلری کتنی ہے؟", False, False), ("سیلری کتنی ہے؟", True, True),
                        ("سمجھ نہیں آئی دوبارہ بتائیں", False, False), ("English mein baat karein", True, False), ("Can you speak Urdu?", False, True)]:
    check(f"wants_urdu({text!r}, {now})", rules.wants_urdu(text, now), want)
check("invisible characters removed", VoiceTTSService.clean_spoken("HR \u200b\u200b \u200b  Will \u200b \u202f call."), "HR Will call.")
check("Urdu booking claim without a booking", "کس دن" in rules.true_claim("آپ کا انٹرویو بک ہو گیا ہے۔", None), True)
check("Urdu booking claim with a booking", rules.true_claim("آپ کا انٹرویو بک ہو گیا ہے۔", ("Monday", "6 PM")), "آپ کا انٹرویو بک ہو گیا ہے۔")
from agent.urdu import NUM, in_urdu, speakable_ur  # noqa: E402
check("urdu numbers 0-99", (len(NUM), NUM[50], NUM[75], NUM[99]), (100, "پچاس", "پچہتر", "ننانوے"))
for text, want in [("30 دسمبر کو رات 9:00 بجے", "تیس دسمبر کو رات نو بجے"), ("3:00 بجے سہ پہر سے 11:00 بجے رات تک", "تین بجے سہ پہر سے گیارہ بجے رات تک"),
                   ("شام 6:30 بجے", "شام ساڑھے چھ بجے"), ("بدھ کو 9:00 PM پر", "بدھ کو رات نو بجے پر"), ("شام 6:00 PM", "شام چھ بجے"),
                   ("40,000 روپے", "چالیس ہزار روپے"), ("نو بجے بجے", "نو بجے"), ("December 30 کو", "تیس دسمبر کو"),
                   ("پتہ ہے: Office 301, 3rd Floor, Main MM Alam Road۔", "پتہ ہے: Office 301, 3rd Floor, Main MM Alam Road۔")]:
    check(f"speakable_ur({text!r})", speakable_ur(text), want)
ur_read = in_urdu("So, Wednesday, December 30 at 9:00 PM. Is that right?")
check("urdu read-back", ur_read, "یعنی بدھ، 30 دسمبر کو رات 9 بجے۔ ٹھیک ہے؟")
from datetime import date as _date  # noqa: E402
check("yes to the urdu read-back books", rules.agreed({"last_user": "ہاں ٹھیک ہے۔", "last_bot": ur_read}, _date(2026, 12, 30), (21, 0)), True)
check("yes to 9 never books 8", rules.agreed({"last_user": "ہاں ٹھیک ہے۔", "last_bot": ur_read}, _date(2026, 12, 30), (20, 0)), False)
check("yes to the 30th never books the 31st", rules.agreed({"last_user": "ہاں ٹھیک ہے۔", "last_bot": ur_read}, _date(2026, 12, 31), (21, 0)), False)
for h in range(4, 11):
    for mm in (0, 15, 30, 45):
        t = in_urdu(f"So, Monday, January 4 at {h}:{mm:02d} PM. Is that right?")
        check(f"urdu read-back {h}:{mm}", rules.times_in(rules.normalise(t)), {(h + 12, mm)})
for q in ("Your interview is booked for Wednesday, December 30 at 9:00 PM at our Faisalabad office, Main ChenOne Road, Regent Mall, 1st Floor, D-Ground. Do you have any questions for me?",
          "Your interview is confirmed for Friday, January 1 at 6:30 PM at our Lahore office. Do you have any questions for me?", "Yes, please go ahead.", "Thank you for your time. Goodbye!"):
    check(f"system line has Urdu: {q[:40]}", bool(in_urdu(q)), True)
for city, role in (("Faisalabad", "Business Sales Executive"), ("Lahore", "Business Sales Executive"), ("Islamabad", "Business Sales Executive")):
    for a in rules.ReadyAnswers(open("company_faq.md", encoding="utf-8").read(), city, role).answers.values():
        check(f"ready answer has Urdu: {a[:40]}", bool(in_urdu(a)), True)
import numpy as _np  # noqa: E402
from agent.tts import SilenceTrimmer  # noqa: E402
_x = _np.concatenate([_np.zeros(4800), _np.full(2400, 5000), _np.zeros(7200), _np.full(2400, 5000), _np.zeros(24000)]).astype(_np.int16)
_t = SilenceTrimmer(24000); _out = b"".join(_t.feed(_x[k:k + 1000].tobytes()) for k in range(0, len(_x), 1000)) + _t.finish()
_want = _x[4800 - 720:4800 + 12000 + 5280].tobytes()
check("trimmer keeps the speech and the pause inside it", _out == _want, True)
check("they said 6, AI wrote 6:30: reads back 6:00", said, f"So, {DAY_TXT} at 6:00 PM. Is that right?")

# --- ready answers -----------------------------------------------------------------------------------------------------
from agent.settings import load_settings  # noqa: E402

ready = rules.ReadyAnswers(load_settings().faq_text(), "Faisalabad", "Business Sales Executive")
isb = rules.ReadyAnswers(load_settings().faq_text(), "Islamabad", "Business Sales Executive")
for text, part in [("سیلری کتنی ہے؟", "fifty thousand"), ("salary kitni hai", "fifty thousand"), ("ٹائمنگ کیا ہے؟", "3:00 PM to 11:00 PM"),
                   ("آفس کہاں ہے؟", "Regent Mall"), ("نب، میں پوچھوں کون کون سے days کو آف ہوتے ہیں؟", "Sunday is off"),
                   ("سیلری بہت کم ہے، زیادہ مل سکتی ہے؟", None), ("انٹرویو کی ٹائمنگ کیا ہے؟", None), ("لاہور کا ایڈریس کیا ہے؟", None),
                   ("salary aur timing kya hai", None), ("ہاں", None)]:
    got = ready.match(text)
    check(f"ready({text!r})", (part in got) if (got and part) else got, True if part else None)
check("ready: Islamabad salary", "forty thousand" in (isb.match("Salary kitni hai?") or ""), True)
check("ready: timing while fixing the interview time", ready.match("ٹائمنگ کیا ہے؟", "What time can you come on Tuesday?"), None)

# --- live WhatsApp calls 2026-12-30 ---------------------------------------------------------------------------------------
from agent import open_questions as oq  # noqa: E402
from agent.turns import takes_over  # noqa: E402
import tempfile  # noqa: E402
from pathlib import Path  # noqa: E402

check("yes + time in two turns is a yes", rules.agreed({"last_user": "6 p.m.", "since_bot": ["Yes, Yes۔", "6 p.m."], "last_bot": "So, Monday, January 4 at 6:00 PM. Is that right?"}, date(2027, 1, 4), (18, 0)), True)
check("yes, then another time: not a yes", rules.agreed({"last_user": "7 PM", "since_bot": ["Yes", "7 PM"], "last_bot": "So, Monday, January 4 at 6:00 PM. Is that right?"}, date(2027, 1, 4), (18, 0)), False)
check("yes, then no: not a yes", rules.agreed({"last_user": "نہیں", "since_bot": ["ہاں", "نہیں"], "last_bot": "So, Monday, January 4 at 6:00 PM. Is that right?"}, date(2027, 1, 4), (18, 0)), False)
check("second question dropped", rules.second_question("What time would you prefer?", ["Can you come on Thursday?"]), True)
check("first question kept", rules.second_question("Can you say that again?", ["Sorry, I could not hear you clearly."]), False)
check("read-back kept after a question", rules.second_question("So, Monday, January 4 at 6:00 PM. Is that right?", ["What time?"]), False)
for t, want in [("اوہ،", False), ("ہاں", False), ("اچھا جی", False), ("ایک منٹ", True), ("نہیں", True), ("میں سات بجے آؤں گا", True)]:
    check(f"takes_over({t!r})", takes_over(t), want)
_p = Path(tempfile.mkdtemp()) / "q.md"
check("open question added", oq.add(_p, [("candidate asked how long probation is", "کنفرم کب ہوتا ہے")]), 1)
check("same question not added twice", oq.add(_p, [("Candidate asked how long is probation", "x")]), 0)
check("no answer yet: not a fact", oq.answered(_p), "")
_p.write_text(_p.read_text(encoding="utf-8").replace("- Jawab:", "- Jawab: 3 mahine"), encoding="utf-8")
check("answered: becomes a fact", "3 mahine" in oq.answered(_p), True)

if FAILED:
    print(f"FAILED {len(FAILED)}:")
    for f in FAILED:
        print("  -", f)
    sys.exit(1)
print("all rule checks passed")
