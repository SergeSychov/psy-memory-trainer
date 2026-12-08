#!/usr/bin/env python3
"""Patch a LIVE psy_08 export: pass the tapped message to psy_14 on «🎧 Послушать» (voice order, step 3f).
`Run — Route` action exam_voice gets `cb_message` (id, text, entities, markup). psy_14 uses it only for ui_compact users.
Refuses if already patched.
Usage: python3 n8n/scripts/patch_psy_08_voice_order.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys

OLD = "if (__vm) return reply('exam_voice', '', { voice_item_id: __vm[1] });"
NEW = "if (__vm) return reply('exam_voice', '', { voice_item_id: __vm[1], cb_message: norm.cb_message || null }); // step 3f voice order"


def patch(wf: dict) -> dict:
    n = next(x for x in wf["nodes"] if x["name"] == "Run — Route")
    js = n["parameters"]["jsCode"]
    if "step 3f voice order" in js:
        raise SystemExit("refuse: already patched")
    if js.count(OLD) != 1:
        raise SystemExit("refuse: anchor not found once")
    n["parameters"]["jsCode"] = js.replace(OLD, NEW)
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.load(open(sys.argv[1], encoding="utf-8"))
    json.dump(patch(wf), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
