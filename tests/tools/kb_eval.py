#!/usr/bin/env python3
"""Knowledge base evaluation for tests/phase2p_test.sh (build plan P2-08).

  kb_eval.py <search url> <token file> <questions.jsonl> <keys.json> <report.json>

Asks every question of the evaluation set (services/conv-intel/testdata/kbeval/questions.jsonl) at the
search URL (which already carries audience/collection_id), with the bearer token in <token file>, and
counts how often the expected article is the first hit and among the first three. keys.json maps each
evaluation key ("en/01-returns") to the document id it was uploaded as. Prints one summary line and
writes the full report (misses included) to report.json.
"""
import json
import statistics
import sys
import time
import urllib.parse
import urllib.request

url, token_file, qfile, keys_file, out = sys.argv[1:6]
token = open(token_file).read().strip()
doc_of = json.load(open(keys_file))
key_of = {v: k for k, v in doc_of.items()}
questions = [json.loads(l) for l in open(qfile, encoding="utf-8") if l.strip()]

top1 = top3 = 0
rr = []
by_lang = {}
lat = []
misses = []
for q in questions:
    sep = "&" if "?" in url else "?"
    req = urllib.request.Request(f"{url}{sep}limit=3&q={urllib.parse.quote(q['q'])}", headers={"Authorization": f"Bearer {token}"})
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=10) as r:
        hits = json.load(r)["items"]
    lat.append((time.monotonic() - t0) * 1000)
    got = [key_of.get(h["document_id"], "?") for h in hits]
    rank = got.index(q["expect"]) + 1 if q["expect"] in got else 0
    lang = by_lang.setdefault(q["lang"], [0, 0])
    lang[1] += 1
    if rank:
        top3 += 1
        lang[0] += 1
        rr.append(1 / rank)
        if rank == 1:
            top1 += 1
        if not all(h.get("citation") for h in hits):
            misses.append({"id": q["id"], "problem": "hit without a citation"})
    else:
        rr.append(0)
        misses.append({"id": q["id"], "q": q["q"], "want": q["expect"], "got": got})

n = len(questions)
lat.sort()
report = {
    "questions": n, "top1": round(100 * top1 / n, 1), "top3": round(100 * top3 / n, 1), "mrr": round(sum(rr) / n, 3),
    "by_language": {k: round(100 * v[0] / v[1], 1) for k, v in sorted(by_lang.items())},
    "latency_ms": {"p50": round(statistics.median(lat), 1), "p95": round(lat[int(0.95 * (n - 1))], 1)},
    "misses": misses,
}
json.dump(report, open(out, "w"), ensure_ascii=False, indent=1)
print(f"top3 {report['top3']} top1 {report['top1']} mrr {report['mrr']} by_language {json.dumps(report['by_language'])} "
      f"p50 {report['latency_ms']['p50']} ms p95 {report['latency_ms']['p95']} ms misses {len(misses)}")
