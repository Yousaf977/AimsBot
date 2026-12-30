"""Questions the agent could not answer. They collect in open_questions.md; HR writes the answer once, and from the next
call on the agent knows it. The agent never makes up an answer by itself."""
from __future__ import annotations

import re
from datetime import datetime
from pathlib import Path

HEAD = ("# Sawal jin ka jawab agent ko nahi pata tha\n\nHar sawal ke neeche `Jawab:` ke aage jawab likh dein (Urdu ya English) aur file save karein. "
        "Agli call se agent khud yeh jawab dega. Khaali chhora hua sawal agent HR ko bhejta rahega.\n")
ITEM = re.compile(r"^## (?P<q>.+?)\n(?P<body>.*?)(?=^## |\Z)", re.S | re.M)


def _words(q: str) -> set[str]:
    skip = {"candidate", "asked", "about", "the", "a", "an", "to", "of", "for", "is", "and", "or", "wants", "their", "before", "query", "regarding"}
    return set(re.findall(r"\w+", q.lower())) - skip


def add(path: Path, items: list[tuple[str, str]]) -> int:
    """items = (what was asked, the caller's own words). Returns how many were new."""
    text = path.read_text(encoding="utf-8") if path.exists() else HEAD
    known, new = [_words(m["q"]) for m in ITEM.finditer(text)], 0
    for q, said in items:
        q, w = " ".join(q.split()).strip(" .") or "?", _words(q)
        if any(w and k and len(w & k) / len(w | k) >= 0.5 for k in known):
            continue
        known.append(w)
        new += 1
        text = text.rstrip() + f"\n\n## {q}\n- Candidate ke alfaaz ({datetime.now():%d %b %H:%M}): {' '.join(said.split())}\n- Jawab:\n"
    if new:
        path.write_text(text, encoding="utf-8")
    return new


def answered(path: Path) -> str:
    """The answered ones, as facts for the agent."""
    if not path.exists():
        return ""
    out = []
    for m in ITEM.finditer(path.read_text(encoding="utf-8")):
        a = re.search(r"^- Jawab:[ \t]*(\S.*)$", m["body"], re.M)
        if a:
            out.append(f"- {m['q'].strip()}: {a[1].strip()}")
    return "\n\n## More answers from HR\n" + "\n".join(out) if out else ""
