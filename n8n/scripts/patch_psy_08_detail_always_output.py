#!/usr/bin/env python3
"""Hotfix for psy_08: «DB — Exam Detail Item» must always emit one item.

The node sits on the only path from the training step to «Run — Train Render». Its query returns 0 rows
when no «Подробнее» was requested (every training start, answer, rating and «Дальше»), and a Postgres node
with 0 rows stops the branch: the session is saved but no message is sent. The next tap on an old picker
then looks stale. Setting alwaysOutputData makes the node emit one empty item (like its sibling
«DB — Flag Exam Item»); Train Render already ignores that item when there is no detail request.

Usage: python3 n8n/scripts/patch_psy_08_detail_always_output.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

NAME = "DB — Exam Detail Item"


def patch(wf: dict) -> dict:
    nodes = [n for n in wf["nodes"] if n["name"] == NAME]
    if len(nodes) != 1:
        raise SystemExit(f"refuse: expected exactly one {NAME}, found {len(nodes)}")
    node = nodes[0]
    if node.get("alwaysOutputData") is True:
        raise SystemExit("refuse: already patched")
    node["alwaysOutputData"] = True
    return wf


if __name__ == "__main__":
    src, dst = sys.argv[1:3]
    out = patch(json.load(open(src, encoding="utf-8")))
    Path(dst).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"patched -> {dst} ({len(out['nodes'])} nodes)")
