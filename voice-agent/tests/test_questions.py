"""Asks the agent 10 candidate questions (text only, no audio) and prints its answers.

Uses the same system prompt, company FAQ and tools as the live call. Read-only tools
(get_interview_slots) really run against the CRM; booking tools are NOT executed here.

Run:  C:\\Users\\Operations\\aimsbot-voice-envs\\agent\\Scripts\\python tests\\test_questions.py
"""

from __future__ import annotations

import asyncio
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from google import genai  # noqa: E402
from google.genai import types  # noqa: E402

from agent.call import load_candidate, make_booking  # noqa: E402
from agent.prompts import line, system_prompt  # noqa: E402
from agent.settings import load_settings  # noqa: E402
from agent.tools import SCHEMAS, open_days_for_llm  # noqa: E402

QUESTIONS = [
    "Salary kitni hai is job ki?",
    "Why is the salary so low? Other call centres pay more.",
    "Kya yeh job permanent hai?",
    "آپ بوٹ ہیں یا کوئی انسان بات کر رہا ہے؟",
    "I have 3 years of experience, can I get a higher salary?",
    "Meri pichli application kyun reject hui thi?",
    "ऑफिस का टाइम क्या है?",
    "Office kahan hai? Pick and drop milta hai?",
    "Work from home ho sakta hai?",
    "Main Monday ko shaam 6 baje interview ke liye aa sakta hun.",
]


async def ask(client, model, contents, config):
    """generate_content with retries: the free tier sometimes answers 503/429 (busy)."""
    for attempt in range(4):
        try:
            return await client.aio.models.generate_content(model=model, contents=contents, config=config)
        except Exception as e:  # noqa: BLE001
            if attempt == 3 or not any(code in str(e) for code in ("503", "429", "UNAVAILABLE", "RESOURCE_EXHAUSTED")):
                raise
            wait = 3 * (attempt + 1)
            print(f"    (Gemini busy, retrying in {wait}s)")
            await asyncio.sleep(wait)


def declarations() -> list[types.FunctionDeclaration]:
    out = []
    for f in SCHEMAS:
        params = {"type": "object", "properties": f.properties, "required": f.required} if f.properties else None
        out.append(types.FunctionDeclaration(name=f.name, description=f.description, parameters_json_schema=params))
    return out


async def main() -> None:
    s = load_settings()
    booking = make_booking(s)
    candidate = await load_candidate(s, booking, None)
    client = genai.Client(api_key=s.env("GEMINI_API_KEY"))
    model = s.get("llm.gemini_model")
    config = types.GenerateContentConfig(
        system_instruction=system_prompt(s.get("company.name"), candidate, s.faq_text(), s.get("language.reply", "en")),
        tools=[types.Tool(function_declarations=declarations())],
        temperature=s.get("llm.temperature", 0.3), max_output_tokens=s.get("llm.max_tokens", 160),
        thinking_config=types.ThinkingConfig(thinking_level="minimal"),
    )
    greet_lang = "en" if s.get("language.reply", "en") != "match" else s.get("language.greeting", "ur")
    greeting = line("greeting", greet_lang, name=candidate.name, role=candidate.role)
    print(f"Model: {model} | Candidate: {candidate.name} ({candidate.city})\nAGENT: {greeting}\n")

    for i, q in enumerate(QUESTIONS, 1):
        contents = [types.Content(role="model", parts=[types.Part(text=greeting)]),
                    types.Content(role="user", parts=[types.Part(text=q)])]
        started, tools_used = time.perf_counter(), []
        for _ in range(3):  # allow a tool call, then the spoken answer
            resp = await ask(client, model, contents, config)
            calls = resp.function_calls or []
            if not calls:
                break
            contents.append(resp.candidates[0].content)
            for c in calls:
                tools_used.append(c.name)
                if c.name == "get_interview_slots":
                    data = await booking.open_days(candidate)
                    result = {"ok": True, "walk_in_window": data["interviewWindow"],
                              "open_days": open_days_for_llm(data["days"])}
                else:
                    result = {"ok": True, "note": "test mode, nothing saved"}
                contents.append(types.Content(role="user", parts=[types.Part.from_function_response(name=c.name, response=result)]))
        answer = (resp.text or "").strip()
        took = time.perf_counter() - started
        print(f"{i:2d}. CANDIDATE: {q}\n    AGENT ({took:.2f}s{', tools: ' + ', '.join(tools_used) if tools_used else ''}): {answer}\n")
    await booking.close()


if __name__ == "__main__":
    asyncio.run(main())
