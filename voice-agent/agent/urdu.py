"""Urdu for the calls where the candidate asks for it: the system's own lines, and numbers written as words.

The Urdu voice reads "9:00" as "nau bajay", so "9:00 بجے" came out as "nau bajay bajay" (live 2026-12-29)."""
from __future__ import annotations

import re

NUM = ("صفر ایک دو تین چار پانچ چھ سات آٹھ نو دس گیارہ بارہ تیرہ چودہ پندرہ سولہ سترہ اٹھارہ انیس بیس اکیس بائیس تئیس چوبیس پچیس "
       "چھبیس ستائیس اٹھائیس انتیس تیس اکتیس بتیس تینتیس چونتیس پینتیس چھتیس سینتیس اڑتیس انتالیس چالیس اکتالیس بیالیس تینتالیس "
       "چوالیس پینتالیس چھیالیس سینتالیس اڑتالیس انچاس پچاس اکاون باون ترپن چون پچپن چھپن ستاون اٹھاون انسٹھ ساٹھ اکسٹھ باسٹھ "
       "تریسٹھ چونسٹھ پینسٹھ چھیاسٹھ سڑسٹھ اڑسٹھ انہتر ستر اکہتر بہتر تہتر چوہتر پچہتر چھہتر ستتر اٹھہتر اناسی اسی اکیاسی بیاسی "
       "تراسی چوراسی پچاسی چھیاسی ستاسی اٹھاسی نواسی نوے اکانوے بانوے ترانوے چورانوے پچانوے چھیانوے ستانوے اٹھانوے ننانوے").split()
DAYS = dict(zip("Monday Tuesday Wednesday Thursday Friday Saturday Sunday".split(), "پیر منگل بدھ جمعرات جمعہ ہفتہ اتوار".split()))
MONTHS = dict(zip("January February March April May June July August September October November December".split(),
                  "جنوری فروری مارچ اپریل مئی جون جولائی اگست ستمبر اکتوبر نومبر دسمبر".split()))
CITIES = {"Faisalabad": "فیصل آباد", "Lahore": "لاہور", "Islamabad": "اسلام آباد"}
_M = "|".join(MONTHS.values())


def number(n: int) -> str:
    out = []
    for size, name in ((10_000_000, "کروڑ"), (100_000, "لاکھ"), (1000, "ہزار"), (100, "سو")):
        if n >= size:
            out.append(f"{number(n // size)} {name}")
            n %= size
    if n or not out:
        out.append(NUM[n])
    return " ".join(out)


def clock_words(h: int, m: int = 0) -> str:
    """The time without "بجے" doubled: 9:00 -> نو بجے, 6:30 -> ساڑھے چھ بجے."""
    if m == 0:
        return f"{NUM[h]} بجے"
    if m == 30 and h > 2:
        return f"ساڑھے {NUM[h]} بجے"
    if m == 30:
        return "ڈیڑھ بجے" if h == 1 else "ڈھائی بجے"
    if m == 15:
        return f"سوا {NUM[h]} بجے"
    if m == 45:
        return f"پونے {NUM[h % 12 + 1]} بجے"
    return f"{NUM[h]} بج کر {NUM[m]} منٹ"


def part_of_day(hour24: int) -> str:
    return "صبح" if hour24 < 12 else "دوپہر" if hour24 < 16 else "شام" if hour24 < 20 else "رات"


def speakable_ur(text: str) -> str:
    """What the Urdu voice is given: no digits next to Urdu words, no doubled "بجے"."""
    def ampm(m: re.Match) -> str:
        h, mins, pm = int(m[1]), int(m[2] or 0), m[3].lower() == "p"
        if not (1 <= h <= 12 and mins < 60):
            return m[0]
        part = part_of_day(h % 12 + (12 if pm else 0))
        before = text[:m.start()].rstrip()
        return ("" if before.endswith(("صبح", "دوپہر", "شام", "رات", "پہر")) else part + " ") + clock_words(h, mins)
    text = re.sub(r"(?<![\d:])(\d{1,2})(?::(\d{2}))?\s*([APap])\.?[Mm]\b\.?(?:\s*بجے)?", ampm, text)
    text = re.sub(r"(?<![\d:])(\d{1,2}):(\d{2})(?:\s*بجے)?", lambda m: clock_words(int(m[1]), int(m[2])) if 1 <= int(m[1]) <= 12 and int(m[2]) < 60 else m[0], text)
    text = re.sub(r"(?<![\d:,])(\d{1,2})\s*بجے", lambda m: clock_words(int(m[1])) if 1 <= int(m[1]) <= 12 else m[0], text)
    text = re.sub(r"\bبجے(\s+بجے)+", "بجے", text)
    for en, ur in {**DAYS, **MONTHS}.items():
        text = re.sub(rf"\b{en}\b", ur, text)
    text = re.sub(rf"\b({_M})\s+(\d{{1,2}})\b", r"\2 \1", text)  # دسمبر 30 -> 30 دسمبر
    text = re.sub(r"(?<![\w,.-])(\d{1,3}(?:,\d{2,3})+|\d{1,7})(?![\w,-])(?=\s*[\u0600-\u06FF])", lambda m: number(int(m[1].replace(",", ""))), text)
    return re.sub(r"\s{2,}", " ", text)


def _day(text: str) -> str:
    m = re.fullmatch(r"(\w+day),? (\w+) (\d+)", text.strip())
    return f"{DAYS[m[1]]}، {m[3]} {MONTHS[m[2]]}" if m and m[1] in DAYS and m[2] in MONTHS else text


def _time(text: str) -> str:
    m = re.fullmatch(r"(\d{1,2}):(\d{2}) ([AP])M", text.strip())
    if not m:
        return text
    h = int(m[1])
    return f"{part_of_day(h % 12 + (12 if m[3] == 'P' else 0))} {h}{'' if m[2] == '00' else ':' + m[2]} بجے"


_D, _T = r"(\w+day,? \w+ \d+)", r"(\d{1,2}:\d{2} [AP]M)"
_ASK = "کیا آپ کچھ پوچھنا چاہیں گے؟"
_RULES = [
    (rf"So, {_D} at {_T}\. Is that right\?", lambda m: f"یعنی {_day(m[1])} کو {_time(m[2])}۔ ٹھیک ہے؟"),
    (rf"Sorry, is {_D} at {_T} okay for you\? Please say yes or no\.", lambda m: f"معاف کیجیے، {_day(m[1])} کو {_time(m[2])} ٹھیک رہے گا؟ ہاں یا نہیں بتا دیں۔"),
    (rf"Can you come on {_D} at {_T}\? Please say yes or no\.", lambda m: f"کیا آپ {_day(m[1])} کو {_time(m[2])} آ سکتے ہیں؟ ہاں یا نہیں بتا دیں۔"),
    (rf"What time can you come on {_D}\?", lambda m: f"{_day(m[1])} کو آپ کتنے بجے آ سکتے ہیں؟"),
    (rf"Your interview is (booked|confirmed) for {_D} at {_T} at our (\w+) office(?:, (.+?))?\.(?: Do you have any questions for me\?)?",
     lambda m: f"آپ کا انٹرویو {_day(m[2])} کو {_time(m[3])} {'بک ہو گیا' if m[1] == 'booked' else 'کنفرم'} ہے، ہمارے {CITIES.get(m[4], m[4])} آفس میں۔"
               + (f" پتہ ہے: {m[5]}۔" if m[5] else "") + f" {_ASK}"),
    (r"Do you have any questions for me\?", lambda m: _ASK),
    (r"Yes, please go ahead\.", lambda m: "جی، پوچھیے۔"),
    (r"Thank you for your time\. Goodbye!", lambda m: "بات کرنے کا شکریہ، اللہ حافظ!"),
    (r"The starting salary is ([a-z -]+) thousand rupees per month\.", lambda m: f"شروع کی سیلری {_THOUSANDS[m[1]]} ہزار روپے مہینہ ہے۔"),
    (r"The working hours are (\d{1,2}:\d{2} [AP]M) to (\d{1,2}:\d{2} [AP]M), Monday to Saturday\.", lambda m: f"ٹائمنگ {_time(m[1])} سے {_time(m[2])} تک ہے، پیر سے ہفتے تک۔"),
    (r"Our (\w+) office is at (.+)\.", lambda m: f"ہمارے {CITIES.get(m[1], m[1])} آفس کا پتہ ہے: {m[2]}۔"),
    (r"Sunday is off\. The first Saturday of every month is a paid holiday\.", lambda m: "اتوار کو چھٹی ہوتی ہے، اور ہر مہینے کے پہلے ہفتے کو بھی، تنخواہ کے ساتھ۔"),
]
_THOUSANDS = {"thirty": "تیس", "thirty-five": "پینتیس", "thirty five": "پینتیس", "forty": "چالیس", "forty-five": "پینتالیس", "forty five": "پینتالیس",
              "fifty": "پچاس", "fifty five": "پچپن", "sixty": "ساٹھ"}


def in_urdu(text: str) -> str | None:
    """A line written by the system (tools, ready answers) in Urdu, or None when it is not one of them."""
    for rx, make in _RULES:
        m = re.fullmatch(rx, text.strip())
        if m:
            try:
                return make(m)
            except KeyError:
                return None
    return None
