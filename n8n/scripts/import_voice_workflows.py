#!/usr/bin/env python3
"""Private import of psy_14_exam_voice + psy_15_voice_file (step 3d).

Substitutes the placeholders that must not live in git:
  __VOICE_FILE_PATH__  -> secret webhook path (kept in ~/.config/psy-memory-trainer/voice_private.json)
  __VOICE_FILE_BASE__  -> `file_base` from the same private JSON (Worker route <host>/<secret>/voice)
Creates the workflows on first run, PUTs them afterwards, then activates both.
Workflow ids are stored in the same private JSON (not in git).

Usage:
  python3 n8n/scripts/import_voice_workflows.py            # dry run: prints what would change
  python3 n8n/scripts/import_voice_workflows.py --apply
"""
from __future__ import annotations

import json
import os
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from _env import api_request  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
PRIV = Path.home() / ".config" / "psy-memory-trainer" / "voice_private.json"
FILES = {"psy_14_exam_voice": ROOT / "n8n/workflows/psy_14_exam_voice.json",
         "psy_15_voice_file": ROOT / "n8n/workflows/psy_15_voice_file.json"}
ALLOWED = {"executionOrder", "saveExecutionProgress", "saveManualExecutions", "saveDataErrorExecution",
           "saveDataSuccessExecution", "executionTimeout", "errorWorkflow", "timezone", "callerPolicy", "callerIds"}


def load_priv() -> dict:
    if PRIV.exists():
        return json.loads(PRIV.read_text())
    d = {"file_path": "pv-" + secrets.token_hex(16), "ids": {}}
    PRIV.parent.mkdir(parents=True, exist_ok=True)
    PRIV.write_text(json.dumps(d, indent=2))
    os.chmod(PRIV, 0o600)
    return d


def main() -> int:
    apply = "--apply" in sys.argv
    priv = load_priv()
    base = str(priv.get("file_base") or "").rstrip("/")
    if not base.startswith("https://") or not base.endswith("/voice"):
        raise SystemExit("refuse: voice_private.json needs file_base = https://<host>/<secret>/voice")
    for name, path in FILES.items():
        raw = path.read_text(encoding="utf-8")
        raw = raw.replace("__VOICE_FILE_BASE__", base).replace("__VOICE_FILE_PATH__", priv["file_path"])
        if "__VOICE_FILE_" in raw:
            raise SystemExit(f"refuse: placeholder left in {name}")
        wf = json.loads(raw)
        settings = {k: v for k, v in (wf.get("settings") or {}).items() if k in ALLOWED}
        body = {"name": wf["name"], "nodes": wf["nodes"], "connections": wf["connections"], "settings": settings}
        wid = priv["ids"].get(name)
        if wid:
            live = api_request("GET", f"/api/v1/workflows/{wid}")
            ln = {n["name"]: n for n in live["nodes"]}
            for n in body["nodes"]:  # keep live webhookIds (registered URLs stay stable)
                if n["name"] in ln and "webhookId" in ln[n["name"]]:
                    n["webhookId"] = ln[n["name"]]["webhookId"]
        print(json.dumps({"workflow": name, "id": wid or "(new)", "nodes": len(body["nodes"]), "apply": apply}))
        if not apply:
            continue
        if wid:
            api_request("PUT", f"/api/v1/workflows/{wid}", body)
        else:
            wid = api_request("POST", "/api/v1/workflows", body)["id"]
            priv["ids"][name] = wid
            PRIV.write_text(json.dumps(priv, indent=2))
        w = api_request("GET", f"/api/v1/workflows/{wid}")
        if not w.get("active") or w.get("versionId") != w.get("activeVersionId"):
            api_request("POST", f"/api/v1/workflows/{wid}/activate")
            w = api_request("GET", f"/api/v1/workflows/{wid}")
        print(json.dumps({"workflow": name, "active": w.get("active"),
                          "versions_match": w.get("versionId") == w.get("activeVersionId")}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
