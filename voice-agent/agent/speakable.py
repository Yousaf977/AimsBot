"""Turn an English answer into words a TTS model reads correctly ("6:30 PM" -> "six thirty P M").

Used for the cloned voice (Chatterbox reads digits, abbreviations and Pakistani names badly).
The word list in config.yaml (tts.cloned.pronounce) is applied first, so HR can fix any word.
"""
from __future__ import annotations

import re

_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven",
         "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"]
_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]
_ORD = {"one": "first", "two": "second", "three": "third", "five": "fifth", "eight": "eighth",
        "nine": "ninth", "twelve": "twelfth"}
_MONTHS = "January|February|March|April|May|June|July|August|September|October|November|December"

# Built-in fixes; config words are added on top (and win).
DEFAULT_WORDS = {
    "CNIC": "C N I C", "CV": "C V", "HR": "H R", "PKR": "rupees", "Rs.": "rupees", "Rs": "rupees",
    "ChenOne": "Chen One", "D-Ground": "D Ground", "Assalam-o-Alaikum": "Assalaam-o-Alaikum",
    "Allah Hafiz": "Allah Haafiz", "Allah Hafez": "Allah Haafiz", "e.g.": "for example", "etc.": "etcetera",
}


def number_words(n: int) -> str:
    if n < 20:
        return _ONES[n]
    if n < 100:
        return _TENS[n // 10] + ("" if n % 10 == 0 else " " + _ONES[n % 10])
    if n < 1000:
        rest = n % 100
        return _ONES[n // 100] + " hundred" + ("" if rest == 0 else " " + number_words(rest))
    for size, name in ((10**9, "billion"), (10**6, "million"), (1000, "thousand")):
        if n >= size:
            rest = n % size
            return number_words(n // size) + " " + name + ("" if rest == 0 else " " + number_words(rest))
    return str(n)


def ordinal_words(n: int) -> str:
    w = number_words(n).split(" ")
    last = w[-1]
    if last in _ORD:
        w[-1] = _ORD[last]
    elif last.endswith("y"):
        w[-1] = last[:-1] + "ieth"
    else:
        w[-1] = last + "th"
    return " ".join(w)


def _time(m: re.Match) -> str:
    h, mins, ampm = int(m.group(1)), m.group(2), (m.group(3) or "")
    words = number_words(h)
    if mins and int(mins):
        words += (" oh " + number_words(int(mins)) if int(mins) < 10 else " " + number_words(int(mins)))
    if ampm:
        words += " " + " ".join(ampm.replace(".", "").upper())
        if ampm.endswith("."):
            words += "."  # the dot also ended the sentence: keep it
    return words


def speakable(text: str, words: dict[str, str] | None = None) -> str:
    fixes = {**DEFAULT_WORDS, **(words or {})}
    for k in sorted(fixes, key=len, reverse=True):  # longest first, whole words only
        text = re.sub(rf"(?<![\w-]){re.escape(k)}(?![\w-])", fixes[k], text)
    # times: 6:30 PM, 5 PM, 11:00 p.m.
    text = re.sub(r"\b(\d{1,2}):(\d{2})\s*([AaPp]\.?[Mm]\.?)?", _time, text)
    text = re.sub(r"\b(\d{1,2})()\s*([AaPp]\.?[Mm]\.?)(?=\W|$)", _time, text)
    # dates: December 25 / 25 December / 25th
    text = re.sub(rf"\b({_MONTHS})\s+(\d{{1,2}})(?:st|nd|rd|th)?\b",
                  lambda m: f"{m.group(1)} {ordinal_words(int(m.group(2)))}", text)
    text = re.sub(rf"\b(\d{{1,2}})(?:st|nd|rd|th)?\s+({_MONTHS})\b",
                  lambda m: f"the {ordinal_words(int(m.group(1)))} of {m.group(2)}", text)
    text = re.sub(r"\b(\d{1,3})(st|nd|rd|th)\b", lambda m: ordinal_words(int(m.group(1))), text)
    # money and plain numbers: 40K, 40,000, 5000
    text = re.sub(r"\b(\d+)\s?[Kk]\b", lambda m: number_words(int(m.group(1))) + " thousand", text)
    text = re.sub(r"\b\d{1,3}(?:,\d{3})+\b", lambda m: number_words(int(m.group(0).replace(",", ""))), text)
    text = re.sub(r"\b\d+\b", lambda m: number_words(int(m.group(0))) if len(m.group(0)) <= 9 else m.group(0), text)
    text = text.replace("%", " percent").replace("&", " and ")
    return re.sub(r"\s{2,}", " ", text).strip()
