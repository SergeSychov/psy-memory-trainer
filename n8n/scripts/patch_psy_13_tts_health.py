#!/usr/bin/env python3
"""Patch a LIVE psy_13_healthcheck export: add the psy-tts /health check (step 3d).

Inserts «HTTP — TTS Health» between «HTTP — Qwen Ping» and «Fin — Report»; the report
adds problem code `tts_health` and counts 11 checks. Idempotent (refuses if present).

Usage: python3 n8n/scripts/patch_psy_13_tts_health.py <live.json> <out.json>
"""
from __future__ import annotations

import json
import sys
import uuid

NODE = "HTTP — TTS Health"
QW_LINE = "if (qw.error !== undefined || !Array.isArray(qw.choices)) problems.push('qwen_ping');\n"
TTS_LINE = (QW_LINE +
            "let tts = {};\n"
            f"try {{ tts = $('{NODE}').first().json || {{}}; }} catch (_e) {{ tts = {{}}; }}\n"
            "if (tts.ok !== true || tts.model_present !== true) problems.push('tts_health');\n")


def patch(wf: dict) -> dict:
    N = {n["name"]: n for n in wf["nodes"]}
    if NODE in N:
        raise SystemExit("refuse: already patched")
    fin = N["Fin — Report"]["parameters"]
    js = fin["jsCode"]
    for old in (QW_LINE, "const checks_total = 10;"):
        if js.count(old) != 1:
            raise SystemExit(f"refuse: anchor count {js.count(old)} for {old[:30]!r}")
    fin["jsCode"] = js.replace(QW_LINE, TTS_LINE).replace("const checks_total = 10;", "const checks_total = 11;")
    q = N["HTTP — Qwen Ping"]
    x, y = q["position"]
    wf["nodes"].append({
        "id": str(uuid.uuid4()), "name": NODE, "type": "n8n-nodes-base.httpRequest", "typeVersion": 4.2,
        "position": [x + 120, y + 220],
        "parameters": {"method": "GET", "url": "http://psy-tts:8080/health", "options": {"timeout": 10000}},
        "onError": "continueRegularOutput", "alwaysOutputData": True,
    })
    c = wf["connections"]
    if c["HTTP — Qwen Ping"]["main"] != [[{"node": "Fin — Report", "type": "main", "index": 0}]]:
        raise SystemExit("refuse: unexpected Qwen Ping wiring")
    c["HTTP — Qwen Ping"]["main"] = [[{"node": NODE, "type": "main", "index": 0}]]
    c[NODE] = {"main": [[{"node": "Fin — Report", "type": "main", "index": 0}]]}
    return wf


if __name__ == "__main__":
    src, dst = sys.argv[1:3]
    out = patch(json.load(open(src, encoding="utf-8")))
    open(dst, "w", encoding="utf-8").write(json.dumps(out, ensure_ascii=False, indent=1))
    print(f"patched -> {dst} ({len(out['nodes'])} nodes)")
