"""Works out which language a piece of text is in, from its script."""

from __future__ import annotations

import re

_ARABIC = re.compile(r"[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]")
_DEVANAGARI = re.compile(r"[\u0900-\u097F]")
_LATIN = re.compile(r"[A-Za-z]")

# Common Roman Urdu / Hinglish words, to tell "kya aap free hain" apart from English.
_ROMAN_URDU = set("""
aap ap hai hain hun hoon ho kya kia nahi nai nhi haan han ji jee mein main mujhe mera meri tum aur ya
kab kahan kyun kaise kitna kitni kitne theek thik acha accha shukriya bhai bata batao chahiye sakta sakti
karna kerna kerdo kardo hoga hogi wala wali abhi kal parso subah shaam raat din waqt paisay tankhwa naukri
""".split())


def detect(text: str, default: str = "en") -> str:
    """Return 'ur', 'hi' or 'en'."""
    if not text:
        return default
    arabic, deva = len(_ARABIC.findall(text)), len(_DEVANAGARI.findall(text))
    if arabic or deva:
        return "ur" if arabic >= deva else "hi"
    if _LATIN.search(text):
        words = re.findall(r"[a-z]+", text.lower())
        if words and sum(w in _ROMAN_URDU for w in words) / len(words) >= 0.2:
            return "ur"
        return "en"
    return default


def script(text: str) -> str:
    """Which voice can read this text: 'ur' for Urdu script, 'hi' for Devanagari, else 'en'."""
    arabic, deva = len(_ARABIC.findall(text or "")), len(_DEVANAGARI.findall(text or ""))
    if arabic or deva:
        return "ur" if arabic >= deva else "hi"
    return "en"
