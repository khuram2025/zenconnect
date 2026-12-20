#!/usr/bin/env python3
"""Synthetic test calls for language detection and switching (build plan P5-07).

Writes tests/data/language/calls.jsonl: one call per line, each a list of caller utterances with the text, the
recognizer's language label (sometimes wrong or missing, as on real lines), the language the caller is really
speaking, and what voice_agent.language.LanguageTracker decides after each one ("expect"). The voice agent's
tests check the targets on it; the channels service's Go tests check that its port decides exactly the same.

The sentences are written for this test (Gulf Arabic, Modern Standard Arabic, Arabizi, English and mixes);
they are not from real calls. Seeded, so the file only changes when this script or the tracker changes.

  PYTHONPATH=services/voice-agent python3 tests/tools/gen_language_calls.py
"""

from __future__ import annotations

import json
import random
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "services/voice-agent"))
from voice_agent.language import LanguageTracker  # noqa: E402

EN = """I want to check my balance
Where is my order? It was due yesterday
Can you help me reset my password
I was charged twice for the same bill
My internet has been down since this morning
I would like to change my delivery address
How much do I owe this month
Can I speak to someone about my account
The app keeps logging me out
I need a copy of my last invoice
When will the technician come to my house
I want to cancel my subscription please
Why is my bill higher than usual
Can you book me an appointment for tomorrow morning
My card was declined but the money left my account
I moved to a new apartment and need to transfer the service
Is there an outage in my area
I did not receive the verification code
Please send me the receipt by email
I want to upgrade to the faster plan
The router lights are blinking red
How long does a refund take
I already called twice about this problem
Can you tell me the status of my complaint
I need to update the phone number on my account""".splitlines()

AR = """ابي اعرف كم رصيدي
وين طلبي؟ كان المفروض يوصل امس
ممكن تساعدني اغير كلمة المرور
انخصم مني مرتين على نفس الفاتورة
الانترنت عندي مقطوع من الصبح
ابغى اغير عنوان التوصيل
كم المبلغ المطلوب مني هذا الشهر
اريد التحدث مع موظف بخصوص حسابي
التطبيق يطلعني كل شوي
احتاج نسخة من آخر فاتورة
متى بيجي الفني للبيت
ابي الغي الاشتراك لو سمحت
ليش الفاتورة هالمرة اغلى من العادة
ممكن تحجز لي موعد بكرة الصبح
البطاقة انرفضت بس الفلوس انسحبت من حسابي
انتقلت لشقة جديدة وابي انقل الخدمة
هل فيه انقطاع في منطقتي
ما وصلني رمز التحقق
ارسل لي الايصال على الايميل
اريد الترقية الى الباقة الاسرع
لمبات الراوتر تومض باللون الاحمر
كم ياخذ وقت استرجاع المبلغ
اتصلت مرتين بخصوص نفس المشكلة
ابي اعرف وش صار على الشكوى حقتي
احتاج احدث رقم الجوال في حسابي""".splitlines()

ARABIZI = """salam, abi a3ref kam el raseed
wain el order mal6i? kan lazim yosal ams
mumkin tsa3dni aghayer el password
ana ma wasalni el code
abgha a7jez maw3ed bukra
3ndi moshkila fi el internet
leish el fatoora ghalya hal marra
shlonak, abi akalim mowadhaf""".splitlines()

AR_MIXED = """ابي اغير الـ password حقي
الـ router ما يشتغل من امس
وصلني SMS بس ما فيه الكود
ابي اسوي upgrade للباقة
الـ app يعلق كل ما افتحه
ممكن ترسل لي الـ invoice على الايميل""".splitlines()

EN_MIXED = """my order number is in the app, inshallah you can see it
thank you habibi, can you check the delivery time
yalla, I need the technician today please""".splitlines()

SHARED_EN = ["ok", "okay", "yes", "no", "thanks", "thank you", "hello", "hi", "sorry", "alright", "yeah", "bye"]
SHARED_AR = ["اوكي", "نعم", "لا", "ايوه", "طيب", "تمام", "شكرا", "مرحبا", "هلا", "يلا"]
LOAN_IN_EN = ["inshallah", "yalla", "khalas", "salam", "habibi", "shukran", "yalla bye", "thank you habibi"]
LOAN_IN_AR = ["ok", "okay", "thank you", "sorry", "bye", "yes"]


def label_for(rng: random.Random, truth: str) -> str | None:
    r = rng.random()
    if r < 0.85:
        return truth
    if r < 0.95:
        return "en" if truth == "ar" else "ar"
    return None


def line(rng: random.Random, lang: str, *, filler_ok: bool = True) -> str:
    r = rng.random()
    if lang == "en":
        if filler_ok and r < 0.12:
            return rng.choice(SHARED_EN)
        if filler_ok and r < 0.17:
            return rng.choice(LOAN_IN_EN)
        if r < 0.25:
            return rng.choice(EN_MIXED)
        return rng.choice(EN)
    if filler_ok and r < 0.10:
        return rng.choice(SHARED_AR)
    if filler_ok and r < 0.16:
        return rng.choice(LOAN_IN_AR)
    if r < 0.28:
        return rng.choice(AR_MIXED)
    if r < 0.36:
        return rng.choice(ARABIZI)
    return rng.choice(AR)


def call(rng: random.Random, i: int) -> dict:
    kind = rng.choices(["ar", "en", "switch"], weights=[45, 35, 20])[0]
    start = "ar" if kind == "ar" else "en" if kind == "en" else rng.choice(["ar", "en"])
    known = rng.random() < 0.2
    initial = start if known else "en"  # the agent's default when the call brings no language
    n = rng.randint(4, 8)
    switch_at = rng.randint(2, n - 2) if kind == "switch" else None
    utts = []
    for k in range(n):
        truth = start if switch_at is None or k < switch_at else ("en" if start == "ar" else "ar")
        if k == 0 and rng.random() < 0.3:
            # Opening greetings: English callers often say "salam", Arabic callers "hello".
            text = rng.choice(["salam alaikum", "hello", "hi"] if truth == "en" else ["hello", "salam alaikum", "مرحبا", "السلام عليكم", "هلا"])
            truth_text = truth
        else:
            # The utterance that switches is a full sentence (a bare "ok" is not a switch).
            text = line(rng, truth, filler_ok=(k != switch_at))
            truth_text = truth
        utts.append({"text": text, "label": label_for(rng, truth), "truth": truth_text})
    return {"id": f"lang-{i:04d}", "known": known, "initial": initial, "languages": ["en", "ar"],
            "switch_at": switch_at, "utterances": utts}


def main() -> None:
    rng = random.Random(5077)
    out = ROOT / "tests/data/language/calls.jsonl"
    out.parent.mkdir(parents=True, exist_ok=True)
    with out.open("w", encoding="utf-8") as f:
        for i in range(500):
            c = call(rng, i)
            t = LanguageTracker(c["languages"], c["initial"], known=c["known"])
            for u in c["utterances"]:
                t.observe(u["text"], u["label"])
                u["expect"] = t.lang
            f.write(json.dumps(c, ensure_ascii=False) + "\n")
    print(f"wrote {out.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
