#!/usr/bin/env python3
"""Patch a LIVE psy_08 export with the «🎧 Послушать» button (step 3d).

String patch on top of the live JSON (the builder has drifted from live; never run it
without --local). Idempotent: refuses if the patch markers are already present.

Usage:
  python3 n8n/scripts/patch_psy_08_voice.py <live.json> <out.json> <psy_14_workflow_id>
"""
from __future__ import annotations

import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIB = (ROOT / "n8n" / "lib" / "exam_voice.js").read_text(encoding="utf-8")
MARK = "step 3d voice"

DETAIL_Q_OLD = "  i.detail_text,\n"
DETAIL_Q_NEW = ("  i.detail_text,\n"
                "  COALESCE((SELECT u.voice_enabled FROM psy.users u "
                "WHERE u.id = NULLIF($1::text, '')::uuid), false) AS voice_enabled,\n")

RENDER_OLD = "  list = applyDetailResult(list, to, detailRow);\n"
RENDER_NEW = ("  const __voiceBefore = list.length;\n"
              "  list = applyDetailResult(list, to, detailRow);\n"
              f"  // {MARK}: «🎧 Послушать» under the last detail chunk (only users with voice_enabled)\n"
              "  list = __voice.addVoiceButton(list, detailRow, st.show_detail.item_id, list.length - __voiceBefore);\n")
RENDER_ANCHOR = "const DETAIL_WIRED = true;"
RENDER_LIB = (f"// ---- {MARK}: n8n/lib/exam_voice.js (inlined) ----\n"
              "const __voice = (function () { const module = { exports: {} };\n" + LIB +
              "\nreturn module.exports; })();\n")

ROUTE_ANCHOR = "if (examTrainFlow) {"
ROUTE_NEW = (f"// ---- {MARK}: «🎧 Послушать» -> psy_14_exam_voice (works with or without an open training) ----\n"
             "{\n"
             "  const __vm = examBtnAny ? /^exam:voice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/"
             ".exec(String(norm.callback_data || '')) : null;\n"
             "  if (__vm) return reply('exam_voice', '', { voice_item_id: __vm[1] });\n"
             "}\n")

EXEC_NAME = "Exec — psy_14 Exam Voice"


def must_replace(s: str, old: str, new: str, where: str) -> str:
    n = s.count(old)
    if n != 1:
        raise SystemExit(f"refuse: anchor in {where} found {n} times")
    return s.replace(old, new)


def patch(wf: dict, psy14_id: str) -> dict:
    N = {n["name"]: n for n in wf["nodes"]}
    blob = json.dumps(wf, ensure_ascii=False)
    if MARK in blob or EXEC_NAME in N:
        raise SystemExit("refuse: already patched")

    q = N["DB — Exam Detail Item"]["parameters"]
    q["query"] = must_replace(q["query"], DETAIL_Q_OLD, DETAIL_Q_NEW, "DB — Exam Detail Item")

    r = N["Run — Train Render"]["parameters"]
    js = must_replace(r["jsCode"], RENDER_OLD, RENDER_NEW, "Run — Train Render")
    js = must_replace(js, RENDER_ANCHOR, RENDER_LIB + RENDER_ANCHOR, "Run — Train Render (anchor)")
    r["jsCode"] = js

    rt = N["Run — Route"]["parameters"]
    rt["jsCode"] = must_replace(rt["jsCode"], ROUTE_ANCHOR, ROUTE_NEW + ROUTE_ANCHOR, "Run — Route")

    sw = N["Run — Switch Action"]
    rules = sw["parameters"]["rules"]["values"]
    if any(x.get("outputKey") == "exam_voice" for x in rules):
        raise SystemExit("refuse: switch rule exists")
    conns = wf["connections"]["Run — Switch Action"]["main"]
    if len(conns) != len(rules):
        raise SystemExit(f"refuse: switch fallback is wired ({len(conns)} outputs for {len(rules)} rules)")
    tmpl = json.loads(json.dumps(rules[-1]))
    tmpl["conditions"]["conditions"][0]["id"] = str(uuid.uuid4())
    tmpl["conditions"]["conditions"][0]["rightValue"] = "exam_voice"
    tmpl["outputKey"] = "exam_voice"
    rules.append(tmpl)
    conns.append([{"node": EXEC_NAME, "type": "main", "index": 0}])

    x, y = sw["position"]
    wf["nodes"].append({
        "id": str(uuid.uuid4()), "name": EXEC_NAME, "type": "n8n-nodes-base.executeWorkflow",
        "typeVersion": 1.2, "position": [x + 300, y + 1400],
        "parameters": {"workflowId": {"__rl": True, "mode": "id", "value": psy14_id},
                       "options": {"waitForSubWorkflow": False}},
    })
    return wf


def main() -> int:
    if len(sys.argv) != 4:
        print(__doc__, file=sys.stderr)
        return 2
    src, dst, wid = sys.argv[1:4]
    wf = json.load(open(src, encoding="utf-8"))
    out = patch(wf, wid)
    Path(dst).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"patched -> {dst} ({len(out['nodes'])} nodes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
