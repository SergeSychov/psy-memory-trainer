#!/usr/bin/env python3
"""Patch a LIVE psy_13_healthcheck export: pick `test_course` deterministically (2026-12-08 fix).

Root cause of the 9 daily problems since 5 Dec: a second `test_course` row appeared (the bot's «новый курс» flow
inserts without a title check), the scalar subqueries `(SELECT ... WHERE c.title = 'test_course')` returned 2 rows
and the whole integrity query failed (db_integrity_error + every dependent code). Now the earliest course
(ORDER BY created_at, id LIMIT 1) is used everywhere, so a duplicate title cannot break the check.
Refuses if already patched.   Usage: patch_psy_13_deterministic_course.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys

USER_OLD = "(SELECT c.user_id FROM psy.courses c WHERE c.title = 'test_course')"
USER_NEW = "(SELECT c.user_id FROM psy.courses c WHERE c.title = 'test_course' ORDER BY c.created_at, c.id LIMIT 1)"
ITEM_OLD = "WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1)"
ITEM_NEW = ("WHERE c.title = 'test_course' AND s.title = 'flag_button_smoke' AND i.ordinal = 1\n"
            "        ORDER BY c.created_at, c.id, s.created_at, s.id LIMIT 1)")


def patch(wf: dict) -> dict:
    node = next(n for n in wf["nodes"] if n["name"] == "Load — DB Integrity")
    q = node["parameters"]["query"]
    if "ORDER BY c.created_at, c.id" in q:
        raise SystemExit("refuse: already patched")
    if q.count(USER_OLD) != 2 or q.count(ITEM_OLD) != 3:
        raise SystemExit(f"refuse: anchors {q.count(USER_OLD)}/{q.count(ITEM_OLD)}")
    node["parameters"]["query"] = q.replace(USER_OLD, USER_NEW).replace(ITEM_OLD, ITEM_NEW)
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.load(open(sys.argv[1], encoding="utf-8"))
    json.dump(patch(wf), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=2)
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
