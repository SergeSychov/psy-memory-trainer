#!/usr/bin/env python3
"""Patch a LIVE psy_13_healthcheck export: short etalon check (step 3f). Refuses if already patched.

Load — DB Integrity gets two columns; Run — Score two problem codes; Fin — Report counts 12 checks.
  etalon_short_col_missing  migration 0016 column is gone (psy_08 still falls back, but the pass/psy_16 would fail)
  etalon_short_bad          a stored short version is empty or not shorter than the full etalon
                            (psy_08 shows it only when non-empty; an over-long one defeats the point)
Coverage (how many items have a short version) is not a problem: NULL means «show the full etalon».

Usage: python3 n8n/scripts/patch_psy_13_etalon_short.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys

SQL_ANCHOR = "  ) AS smoke_foreign_reason"
SQL_ADD = """  ) AS smoke_foreign_reason,
  EXISTS(SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'psy' AND table_name = 'exam_items' AND column_name = 'etalon_short') AS etalon_short_col_ok,
  (
    SELECT count(*) FROM psy.exam_items i
    WHERE (to_jsonb(i) ->> 'etalon_short') IS NOT NULL
      AND (btrim(to_jsonb(i) ->> 'etalon_short') = ''
           OR length(to_jsonb(i) ->> 'etalon_short') >= length(COALESCE(i.etalon, '')))
  )::int AS etalon_short_bad"""
SCORE_ANCHOR = "push(String(db.smoke_foreign_reason || '') === 'not_owner', 'smoke_flag_owner_check');\n"
SCORE_ADD = SCORE_ANCHOR + (
    "// step 3f short etalon: column present, stored short versions usable (NULL = full etalon fallback)\n"
    "push(db.etalon_short_col_ok === true || db.etalon_short_col_ok === 't', 'etalon_short_col_missing');\n"
    "push(Number(db.etalon_short_bad) === 0, 'etalon_short_bad');\n")


def once(s: str, old: str, new: str, where: str) -> str:
    if s.count(old) != 1:
        raise SystemExit(f"refuse: anchor in {where} found {s.count(old)} times")
    return s.replace(old, new)


def patch(wf: dict) -> dict:
    N = {n["name"]: n for n in wf["nodes"]}
    q = N["Load — DB Integrity"]["parameters"]["query"]
    if "etalon_short" in q:
        raise SystemExit("refuse: already patched")
    N["Load — DB Integrity"]["parameters"]["query"] = once(q, SQL_ANCHOR, SQL_ADD, "DB Integrity")
    sc = N["Run — Score"]["parameters"]
    sc["jsCode"] = once(sc["jsCode"], SCORE_ANCHOR, SCORE_ADD, "Score")
    fin = N["Fin — Report"]["parameters"]
    fin["jsCode"] = once(fin["jsCode"], "const checks_total = 11;", "const checks_total = 12;", "Report")
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.load(open(sys.argv[1], encoding="utf-8"))
    json.dump(patch(wf), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
