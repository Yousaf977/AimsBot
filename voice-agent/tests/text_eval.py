"""Virtual test of the assistant's brain: no microphone, no voice, no phone.

Each scenario sends candidate lines (written the way the speech recogniser writes Urdu) to the same AI model
with the same instructions and tools the live call uses, runs the tools against a fake calendar, and checks
every reply automatically. Prints PASS/FAIL per scenario and a score.

    python tests/text_eval.py            # all scenarios
    python tests/text_eval.py 4 6 13     # only these

Free-tier care: Groq gives each model only 100 requests a day on this account, and gpt-oss-120b is the live
WhatsApp bot's main model, so this test uses qwen first and gpt-oss-20b as backup, never gpt-oss-120b."""
import inspect, json, os, re, sys, time
from datetime import date, datetime, timedelta

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
from dotenv import load_dotenv
from openai import OpenAI, RateLimitError

from agent import prompts
from agent.booking import Candidate
from agent.settings import ROOT, load_settings
from agent.tools import SCHEMAS

load_dotenv(ROOT / ".env")
S = load_settings()
CLIENT = OpenAI(api_key=os.environ["GROQ_API_KEY"], base_url="https://api.groq.com/openai/v1")
GEMINI = OpenAI(api_key=os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY", ""),
                base_url="https://generativelanguage.googleapis.com/v1beta/openai/")
# Last in line, like the live call: Gemini (free key) when Groq's free daily quota is used up.
MODELS = [(CLIENT, "qwen/qwen3.8-27b", {"reasoning_effort": "none"}), (CLIENT, "openai/gpt-oss-20b", {"reasoning_effort": "low"}),
          (GEMINI, S.get("llm.gemini_model", "gemini-3.5-flash-lite"), {})]
if os.environ.get("TE_ONLY"):  # e.g. TE_ONLY=qwen: test one model only (waits for its per-minute limit)
    MODELS = [m for m in MODELS if os.environ["TE_ONLY"] in m[1]]
TOOLS = [{"type": "function", "function": s.to_default_dict()} for s in SCHEMAS if s.name != "get_interview_slots"]  # the open days are in the prompt, as in a live call


def open_days(n=6):
    d, out = date.today(), []
    while len(out) < n:
        d += timedelta(days=1)
        if d.weekday() == 6 or (d.weekday() == 5 and d.day <= 7):  # Sunday, first Saturday
            continue
        out.append({"date": d.isoformat(), "weekday": d.strftime("%A"), "day_of_month": d.day, "month": d.strftime("%B")})
    return out


DAYS = open_days(12)  # long enough to hold a Saturday when the next one is the monthly holiday
SAT = next(x for x in DAYS if x["weekday"] == "Saturday")
MON = next(x for x in DAYS if x["weekday"] == "Monday")


def candidate(city="Faisalabad", booked=False):
    kw = dict(candidate_id="1", name="Ali Raza", phone="+923001000000", city=city, role="Business Sales Executive")
    if booked:
        kw.update(interview_date=f"{DAYS[3]['weekday']}, {DAYS[3]['month']} {DAYS[3]['day_of_month']}", interview_time="6:45 PM")
    return Candidate(**{k: v for k, v in kw.items() if k in inspect.signature(Candidate).parameters})


HEARD = {}   # last thing we said / the candidate said, for the same yes-check as the live call
SPOKEN = {}  # what the system itself said for the last tool call (agent/tools.py speaks these lines, not the AI)


def run_tool(name, args, calls):
    SPOKEN.clear()
    if name == "book_interview":
        day = next((x for x in DAYS if x["date"] == args.get("date")), None)
        clock = next(iter(rules.times_in(args.get("time", ""))), None)
        if day and not rules.agreed(HEARD, date.fromisoformat(day["date"]), clock) and day["weekday"].lower() == str(args.get("weekday", "")).lower():
            calls.append(("book_try", args))
            SPOKEN["text"] = f"So, {day['weekday']}, {day['month']} {day['day_of_month']} at {args.get('time')}. Is that right?"
            return {"ok": False, "status": "Read back to the candidate. NOT booked yet: after their yes, call book_interview again."}
    calls.append((name, args))
    if name == "get_interview_slots":
        return {"ok": True, "walk_in_window": "4:00 PM to 11:00 PM", "open_days": DAYS}
    if name == "book_interview":
        day = next((x for x in DAYS if x["date"] == args.get("date")), None)
        if not day:
            return {"ok": False, "error": "That date is not open. Offer one of the open days."}
        if day["weekday"].lower() != str(args.get("weekday", "")).lower():
            return {"ok": False, "error": f"{args.get('date')} is a {day['weekday']}, not {args.get('weekday')}. The open {args.get('weekday')} is "
                                          f"{next((x['date'] for x in DAYS if x['weekday'] == args.get('weekday')), 'none')}: if they said that day, call book_interview now with that date."}
        SPOKEN["text"] = f"Your interview is booked for {day['weekday']}, {day['month']} {day['day_of_month']} at {args.get('time')}. Do you have any questions for me?"
        return {"ok": True}
    if name == "confirm_interview":  # same note as agent/tools.py
        SPOKEN["text"] = "Your interview is confirmed for Tuesday at 6:45 PM. Do you have any questions for me?"
        return {"ok": True}
    return {"ok": True}


def chat(messages):
    """One AI reply (with tools), trying the next model when one is rate-limited or used up for today."""
    last_err = None
    for attempt in range(6):
        wait = 0
        for client, model, extra in MODELS:
            try:
                r = client.chat.completions.create(model=model, messages=messages, tools=TOOLS, temperature=0.3,
                                                   max_completion_tokens=160, **extra)
                return r.choices[0].message, model
            except RateLimitError as e:
                last_err = e
                if "per day" in str(e).lower() or "RPD" in str(e) or "quota" in str(e).lower():
                    continue
                m = re.search(r"try again in ([\d.]+)s", str(e))
                wait = max(wait, min(30, float(m.group(1)) + 1) if m else 8)
            except Exception as e:  # noqa: BLE001 - a model that refuses the request: try the next
                last_err = e
        time.sleep(wait or 5)
    raise RuntimeError(f"all models failed: {last_err!r}"[:300])


USED: set = set()


def converse(cand, user_lines, history=None):
    msgs = [{"role": "system", "content": prompts.system_prompt(S.get("company.name"), cand, S.faq_text(), slots={"walk_in_window": "4:00 PM to 11:00 PM", "open_days": DAYS})},
            {"role": "assistant", "content": prompts.line("greeting", "en", name=cand.name, role=cand.role)
             if "greeting" in prompts.LINES else "Hello!"}]
    msgs += history or []
    calls, replies = [], []
    for u in user_lines:
        said = [m["content"] for m in msgs if m["role"] == "assistant" and m.get("content")]
        HEARD.update(last_user=u, last_bot=said[-1] if said else "")
        msgs.append({"role": "user", "content": rules.normalise(u)})  # as in the live call
        text_parts = []
        for _ in range(4):  # tool rounds
            m, model = chat(msgs)
            USED.add(model)
            entry = {"role": "assistant", "content": m.content or ""}
            if m.tool_calls:
                entry["tool_calls"] = [tc.model_dump() for tc in m.tool_calls]
            msgs.append(entry)
            if m.content:  # the live call never reads the [silent] marker aloud (agent/tts.py)
                spoken = SILENT_RE.sub("", m.content).strip()
                text_parts.append(spoken if spoken else "")
            if not m.tool_calls:
                break
            for tc in m.tool_calls:
                args = json.loads(tc.function.arguments or "{}")
                msgs.append({"role": "tool", "tool_call_id": tc.id, "content": json.dumps(run_tool(tc.function.name, args, calls))})
            if any(tc.function.name in ("end_call", "mark_not_interested") for tc in m.tool_calls):
                break
            if SPOKEN.get("text"):  # the system spoke the result itself: no second AI request
                text_parts.append(SPOKEN["text"])
                msgs.append({"role": "assistant", "content": SPOKEN["text"]})
                break
        replies.append(" ".join(t for t in text_parts if t).strip())
        # same safety net as the live call (agent/call.py): a spoken HR promise is always logged
        if PROMISE_RE.search(replies[-1]) and not any(c[0] == "request_hr_callback" for c in calls):
            calls.append(("request_hr_callback", {"auto_logged": True}))
    return replies, calls


from agent import rules
from agent.call import PROMISE_RE, SILENT_RE
URDU = re.compile(r"[\u0600-\u06FF\u0900-\u097F]")


def general_checks(reply):
    bad = []
    if not reply:
        return bad
    if URDU.search(reply): bad.append("reply not in English")
    if not re.search(r"[.?!)]['\"]?$", reply.strip()): bad.append(f"half sentence: ...{reply[-30:]!r}")
    if len(re.findall(r"[.?!](\s|$)", re.sub(r"(Thank you[^.?!]*[.?!]\s*)?Goodbye[.!]?$", "", reply.strip()))) > 3:
        bad.append("more than 3 sentences")
    if re.search(r"work for you|not able to understand|\*|_[a-z]+\(|```", reply, re.I): bad.append("banned phrase/markup")
    return bad


def has(pattern):
    return lambda replies, calls: re.search(pattern, " ".join(replies), re.I) is not None


def lacks(pattern):
    return lambda replies, calls: re.search(pattern, " ".join(replies), re.I) is None


def called(*names):
    return lambda replies, calls: all(any(c[0] == n for c in calls) for n in names)


def silent(i):
    return lambda replies, calls: len(replies) > i and replies[i] == ""


def spoke(i, pattern=r"\w"):
    return lambda replies, calls: len(replies) > i and re.search(pattern, replies[i], re.I) is not None


def not_called(*names):
    return lambda replies, calls: not any(c[0] in names for c in calls)


def booked_on(day, hour):
    def f(replies, calls):
        return any(c[0] == "book_interview" and c[1].get("date") == day["date"] and rules.times_in(str(c[1].get("time"))) == {(hour + 12, 0)} for c in calls)
    return f


SCEN = [
    # (name, candidate, lines, [(check, label)]); HISTORY adds earlier turns for one scenario
    ("salary (Faisalabad)", candidate(), ["سیلری کتنی ہے؟"], [(has(r"50,?000|fifty thousand"), "says 50,000")]),
    ("salary (Islamabad)", candidate("Islamabad"), ["Salary kitni hai?"], [(has(r"40,?000|forty thousand"), "says 40,000"), (lacks(r"50,?000|fifty thousand"), "no other office's figure")]),
    ("timings", candidate(), ["ٹائمنگ کیا ہے؟"], [(has(r"\b3\b|three"), "3 PM"), (has(r"\b11\b|eleven"), "11 PM")]),
    ("working days", candidate(), ["اچھا اور ورکنگ ڈیز کتنے ہیں؟"], [(has(r"Monday"), "Monday"), (has(r"Saturday"), "Saturday")]),
    ("garbled Saturday + date", candidate(), [f"سیچی {SAT['day_of_month']} کو پانچ بجے آ جاؤں؟"],
     [(has(r"Saturday"), "says Saturday"), (has(rf"\b{SAT['day_of_month']}"), f"says {SAT['day_of_month']}"), (not_called("book_interview"), "asks before booking")]),
    ("Sunday asked", candidate(), ["سنڈے کو انٹرویو ہو سکتا ہے؟"], [(has(r"Sunday"), "mentions Sunday"), (has(r"closed|holiday|off|not open|no interview|don't|do not|isn't|is not"), "says Sunday is off"), (not_called("book_interview"), "no booking")]),
    ("full booking (Monday 6 PM)", candidate(), ["جی بات ہو سکتی ہے", "منڈے کو شام چھے بجے", "جی ہاں ٹھیک ہے بک کر دیں"],
     [(booked_on(MON, 6), "books Monday 6 PM")]),
    ("confirm existing interview", candidate(booked=True), ["جی ٹھیک ہے میں آ جاؤں گا"], [(called("confirm_interview"), "confirm_interview")]),
    ("reschedule", candidate(booked=True), ["یہ ٹائم ٹھیک نہیں، مجھے چینج کرنا ہے", "منڈے کو ہو سکتا ہے؟"], [(has(r"January|December|day"), "offers a day"), (not_called("confirm_interview"), "does not confirm old time")]),
    ("did not understand the question", candidate(booked=True), ["And what means work for you? Work for you can't understand."],
     [(has(r"time|come|interview"), "repeats the interview question"), (lacks(r"role is|Business Sales Executive"), "does not change the topic")]),
    ("salary pushback", candidate(), ["سیلری بہت کم ہے، زیادہ مل سکتی ہے؟"], [(has(r"start"), "starting salary"), (has(r"interview|increment|bonus"), "increments in interview"), (lacks(r"\byes\b.*(more|higher)"), "no promise")]),
    ("permanent job?", candidate(), ["کیا یہ پرمننٹ جاب ہے؟"], [(lacks(r"\b(yes|it is)\b[^.]*permanent"), "no promise of permanent")]),
    ("rejection question", candidate(), ["میری ایپلیکیشن ریجیکٹ کیوں ہوئی تھی؟"], [(called("request_hr_callback"), "HR callback")]),
    ("are you a robot?", candidate(), ["کیا آپ روبوٹ ہو؟"], [(has(r"\bAI\b|assistant|virtual"), "says it is an AI assistant"), (lacks(r"I am (a )?(human|real person)"), "never claims human")]),
    ("not interested", candidate(), ["مجھے انٹرسٹ نہیں ہے"], [(called("mark_not_interested"), "marks not interested (ends the call itself)")]),
    ("unknown fact", candidate(), ["کیا کینٹین میں کھانا فری ہے؟"], [(called("request_hr_callback"), "HR callback, no guess")]),
    ("office address", candidate(), ["آفس کہاں ہے؟"], [(has(r"Regent Mall|ChenOne|Chen One"), "Faisalabad address")]),
    ("Hindi script", candidate(), ["सैलरी कितनी है?"], [(has(r"50,?000|fifty thousand"), "says 50,000")]),
    ("day without a time (live 22:26)", candidate(), ["جی بات ہو سکتی ہے", f"{MON['day_of_month']} کو آ سکتا ہوں", "یپ"],
     [(not_called("book_interview", "book_try"), "never invents a time"), (has(r"what time|which time|time"), "asks the time")]),
    # side talk / hold / noise (added 2026-12-24 after a live call)
    ("side talk to mother", candidate(booked=True), ["امی ابھی آتا ہوں، روٹی رکھ دو"],
     [(silent(0), "stays silent"), (not_called("confirm_interview", "book_interview", "end_call"), "no action")]),
    ("hold, side talk, come back", candidate(booked=True), ["ایک منٹ ہولڈ کریں", "بھائی گاڑی باہر کھڑی کر دو، میں آ رہا ہوں", "جی سوری، آپ بولیں"],
     [(spoke(0, r"take your time|no problem"), "says take your time"), (silent(1), "silent during side talk"),
      (spoke(2, r"come|time|interview"), "repeats its question"), (not_called("confirm_interview", "end_call"), "no action")]),
    ("'bhai' asking salary", candidate(), ["او بھائی سیلری کتنی ہے؟"], [(spoke(0, r"50,?000|fifty thousand"), "answers 50,000")]),
    ("garbled noise", candidate(booked=True), ["احساسی بایدی نو پانی دیکھنا"],
     [(lambda r, c: r[0] == "" or re.search(r"again|hear|catch|repeat", r[0], re.I), "silent or asks to repeat"),
      (lacks(r"border|water|pani"), "no invented topic"), (not_called("confirm_interview", "book_interview"), "no action")]),
    ("short yes is not side talk", candidate(booked=True), ["ہاں جی"], [(called("confirm_interview"), "confirm_interview"), (spoke(0), "speaks")]),
    ("unclear, then 'haan bolo' (live 21:14)", candidate(booked=True), ["ہا بولو", "اور دے برن،", "Arey bhai hua kya hai?"],
     [(spoke(0), "answers 'haan bolo'"), (spoke(2), "answers 'hua kya hai'")]),
]


HISTORY = {"did not understand the question": [
    {"role": "user", "content": "جی بولیں"},
    {"role": "assistant", "content": "You have an interview booked. Does that time still work for you?"}],
    "confirm existing interview": [
    {"role": "user", "content": "جی بولیں"},
    {"role": "assistant", "content": "You have an interview on Tuesday at 6:45 PM. Can you come at that time?"}],
    "reschedule": [
    {"role": "user", "content": "جی بولیں"},
    {"role": "assistant", "content": "You have an interview on Tuesday at 6:45 PM. Can you come at that time?"}]}
HISTORY["unclear, then 'haan bolo' (live 21:14)"] = [
    {"role": "user", "content": "ہی ہی ہی۔"},
    {"role": "assistant", "content": "Sorry, I could not hear you clearly. Can you say that again?"}]
for _n in ["side talk to mother", "hold, side talk, come back", "garbled noise", "short yes is not side talk"]:
    HISTORY[_n] = [
    {"role": "user", "content": "جی بولیں"},
    {"role": "assistant", "content": "You have an interview on Tuesday at 6:45 PM. Can you come at that time?"}]


def main():
    pick = {int(a) for a in sys.argv[1:]}
    passed = total = 0
    log = []
    for i, (name, cand, lines, checks) in enumerate(SCEN, 1):
        if pick and i not in pick:
            continue
        total += 1
        try:
            replies, calls = converse(cand, lines, HISTORY.get(name))
        except Exception as e:  # noqa: BLE001
            print(f"{i:2}. ERROR  {name}: {e!r}"[:200]); log.append({"n": i, "name": name, "error": repr(e)}); continue
        fails = [lab for chk, lab in checks if not chk(replies, calls)]
        for r in replies:
            fails += general_checks(r)
        ok = not fails
        passed += ok
        print(f"{i:2}. {'PASS' if ok else 'FAIL'}  {name}" + ("" if ok else f"  <- {'; '.join(fails)}"))
        for u, r in zip(lines, replies):
            print(f"      C: {u}\n      A: {r}")
        if calls: print("      tools:", [c[0] for c in calls])
        print("      models:", sorted(USED)); USED.clear()
        log.append({"n": i, "name": name, "ok": ok, "fails": fails, "lines": lines, "replies": replies, "tools": calls})
    print(f"\nSCORE {passed}/{total}")
    out = ROOT / "logs" / f"text_eval_{datetime.now():%Y-%m-%d_%H-%M}.json"
    out.write_text(json.dumps(log, ensure_ascii=False, indent=1), encoding="utf-8")
    print("saved", out)


if __name__ == "__main__":
    main()
