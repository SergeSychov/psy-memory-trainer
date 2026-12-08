#!/usr/bin/env python3
"""Patch a LIVE psy_09_lecture_core export: friendly answer when a new course title already exists (migration 0017).

 * DB — Ensure Course (x3): before inserting, look for a course in the same workspace with the same normalized title
   (lower case, collapsed spaces). Found → no insert, reason 'duplicate_course'. A concurrent insert that hits the
   unique index is caught by the After node (Postgres error item mentioning the index).
 * Run — After Ensure Course (x3): pass error 'duplicate_course'.
 * lecture_intake reducer (4 embedded copies): onEnsureCourse shows «Курс с таким названием уже есть — выберите его
   в списке или придумайте другое название.» and stays on the title step. Other failures unchanged.
Refuses if already patched.   Usage: patch_psy_09_course_unique.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys

MARK = "course title unique"
SQL_OLD = """ins AS (
  INSERT INTO psy.courses (user_id, workspace_id, title)"""
SQL_DUP = """dup AS (
  -- course title unique: same workspace, same title ignoring case and repeated spaces
  SELECT c.id
  FROM psy.courses c, ws, cleaned
  WHERE c.workspace_id = ws.workspace_id
    AND lower(regexp_replace(btrim(c.title), '\\s+', ' ', 'g'))
        = lower(regexp_replace(btrim(cleaned.title), '\\s+', ' ', 'g'))
  LIMIT 1
),
ins AS (
  INSERT INTO psy.courses (user_id, workspace_id, title)"""
SQL_WHERE_OLD = "  WHERE cleaned.title IS NOT NULL AND char_length(cleaned.title) >= 2\n"
SQL_WHERE_NEW = "  WHERE cleaned.title IS NOT NULL AND char_length(cleaned.title) >= 2\n    AND NOT EXISTS (SELECT 1 FROM dup)\n"
SQL_REASON_OLD = "  CASE WHEN EXISTS (SELECT 1 FROM ins) THEN NULL ELSE 'bad_course' END AS reason,"
SQL_REASON_NEW = ("  CASE WHEN EXISTS (SELECT 1 FROM ins) THEN NULL\n"
                  "       WHEN EXISTS (SELECT 1 FROM dup) THEN 'duplicate_course'\n"
                  "       ELSE 'bad_course' END AS reason,")

AFTER_OLD = "  error: ok ? null : String(j.reason || 'bad_course'),"
AFTER_NEW = ("  // course title unique: a race that hits the unique index arrives as a Postgres error item\n"
             "  error: ok ? null : (String(j.reason || '') === 'duplicate_course'\n"
             "    || /courses_workspace_title_norm_uidx/.test(typeof j.error === 'string' ? j.error : JSON.stringify(j.error || ''))\n"
             "    ? 'duplicate_course' : String(j.reason || 'bad_course')),")

RED_OLD = "    return result(next, [mk(to, errorText('bad_course'), { buttons: [cancelRow()], expect: 'text' })], []);"
RED_NEW = ("    // course title unique: friendly, gender-neutral wording; the title step stays open for another name\n"
           "    const dupText = 'Курс с таким названием уже есть — выберите его в списке или придумайте другое название.';\n"
           "    return result(next, [mk(to, res && res.error === 'duplicate_course' ? dupText : errorText('bad_course'), { buttons: [cancelRow()], expect: 'text' })], []);")


def patch(wf: dict) -> dict:
    counts = {"sql": 0, "after": 0, "reducer": 0}
    for n in wf["nodes"]:
        p = n.get("parameters", {})
        if MARK in json.dumps(p, ensure_ascii=False):
            raise SystemExit("refuse: already patched")
        if n["name"].startswith("DB — Ensure Course"):
            q = p["query"]
            for old, new in ((SQL_OLD, SQL_DUP), (SQL_WHERE_OLD, SQL_WHERE_NEW), (SQL_REASON_OLD, SQL_REASON_NEW)):
                if q.count(old) != 1:
                    raise SystemExit(f"refuse: sql anchor in {n['name']}: {q.count(old)}")
                q = q.replace(old, new)
            p["query"] = q
            counts["sql"] += 1
        js = p.get("jsCode")
        if js and n["name"].startswith("Run — After Ensure Course"):
            if js.count(AFTER_OLD) != 1:
                raise SystemExit(f"refuse: after anchor in {n['name']}")
            p["jsCode"] = js.replace(AFTER_OLD, AFTER_NEW)
            counts["after"] += 1
        elif js and "function onEnsureCourse(" in js:
            if js.count(RED_OLD) != 1:
                raise SystemExit(f"refuse: reducer anchor in {n['name']}: {js.count(RED_OLD)}")
            p["jsCode"] = js.replace(RED_OLD, RED_NEW)
            counts["reducer"] += 1
    if counts != {"sql": 3, "after": 3, "reducer": 4}:
        raise SystemExit(f"refuse: unexpected counts {counts}")
    print(counts)
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.load(open(sys.argv[1], encoding="utf-8"))
    json.dump(patch(wf), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
