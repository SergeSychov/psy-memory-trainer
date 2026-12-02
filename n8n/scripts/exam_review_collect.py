#!/usr/bin/env python3
"""READ-ONLY collector for exam_review_report.js. Runs ON the server that hosts the database:

  ssh <host> "PSY_DB_CONTAINER=<db container> PSY_SETS=<hex prefix>[,<hex prefix>] python3 -" < n8n/scripts/exam_review_collect.py > collected.json

For every set prefix it prints the items and, per question, the same top-6 fragments the generator saw
(bge-m3 query embedding through the Ollama container + psy.match_exam_chunks, a SELECT-only function).
No writes, no LLM calls, no secrets: container names come from the environment, nothing is hard-coded.
The output holds course text: keep it OUTSIDE git (e.g. ~/.config/psy-memory-trainer/...).
"""

import json
import os
import re
import subprocess
import sys
import urllib.request

DB = os.environ.get("PSY_DB_CONTAINER", "").strip()
OLLAMA = os.environ.get("PSY_OLLAMA_CONTAINER", "ollama").strip()
MODEL = os.environ.get("PSY_EMBED_MODEL", "bge-m3").strip()
SETS = [s.strip() for s in os.environ.get("PSY_SETS", "").split(",") if s.strip()]


def die(msg):
    print(json.dumps({"error": msg}), file=sys.stderr)
    sys.exit(2)


if not DB or not SETS:
    die("PSY_DB_CONTAINER and PSY_SETS are required")
for s in SETS:
    if not re.fullmatch(r"[0-9a-f-]{4,36}", s):
        die("bad set prefix")


def psql(sql):
    p = subprocess.run(
        ["docker", "exec", "-i", DB, "psql", "-U", "postgres", "-d", "postgres", "-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=1"],
        input=sql, capture_output=True, text=True,
    )
    if p.returncode != 0:
        die("psql failed")
    return p.stdout.strip()


def ollama_ip():
    out = subprocess.check_output(
        ["docker", "inspect", OLLAMA, "--format", "{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}"]
    ).decode().split()
    return out[0] if out else ""


def embed(ip, text):
    req = urllib.request.Request(
        "http://%s:11434/api/embeddings" % ip,
        data=json.dumps({"model": MODEL, "prompt": text[:2000]}).encode(),
        headers={"Content-Type": "application/json"},
    )
    return json.load(urllib.request.urlopen(req, timeout=120))["embedding"]


def lit(text):
    return "'" + text.replace("'", "''") + "'"


ip = ollama_ip()
result = {"sets": {}}
for prefix in SETS:
    row = psql(
        "SELECT COALESCE(json_agg(row_to_json(t) ORDER BY t.ordinal), '[]'::json) FROM ("
        "SELECT s.id::text AS exam_set_id, i.id::text AS item_id, i.ordinal, i.question_text, i.etalon, i.bullets, "
        "i.choice_a, i.choice_b, i.choice_c, i.choice_d, i.answer_key, i.explanation_simple, i.why_wrong, i.coverage "
        "FROM psy.exam_items i JOIN psy.exam_sets s ON s.id = i.exam_set_id "
        "WHERE s.id::text LIKE %s) t;" % lit(prefix + "%")
    )
    items = json.loads(row or "[]")
    if not items:
        die("no items for a set prefix")
    set_id = items[0]["exam_set_id"]
    frags = {}
    for it in items:
        arr = ""
        if ip:
            try:
                arr = "'{" + ",".join(repr(float(x)) for x in embed(ip, it["question_text"])) + "}'::real[]"
            except Exception:  # keyword path, same as the generator's fallback
                arr = ""
        out = psql(
            "SELECT COALESCE(json_agg(json_build_object('text', m.text, 'score', m.score) ORDER BY m.score DESC), '[]'::json) "
            "FROM (SELECT x.text, x.score FROM psy.match_exam_chunks(%s::uuid, %s, %s, 12) x "
            "WHERE length(x.text) >= 200 ORDER BY x.score DESC LIMIT 6) m;" % (lit(set_id), arr if arr else "NULL", lit(it["question_text"]))
        )
        frags[str(it["ordinal"])] = json.loads(out or "[]")
    result["sets"][prefix] = {"exam_set_id_prefix": set_id[:8], "items": items, "fragments": frags}
print(json.dumps(result, ensure_ascii=False))
