#!/usr/bin/env python3
"""Patch a LIVE psy_14_exam_voice export: voice above the grade buttons (follow-up to step 3f). Refuses if patched.

Gated by ui_compact (passed from psy_08 Route; psy_08 also passes the tapped message as `cb_message`).
When a ui_compact user taps «🎧 Послушать» under a message with the 4 grades + «⋯ Действия»:
  audio is sent as before → the tapped message loses its keyboard (editMessageText, same text) →
  one short message under the audio carries the 4 grades + «⋯ Действия» (fixed 2,2,1 shape), so the single
  active set is always last. Callbacks unchanged. Anything else (no flag, no grades in the markup, a failed
  send): nothing changes. Also: «Не нашёл этот вопрос» → «Этот вопрос не найден.» (everyone).

Usage: python3 n8n/scripts/patch_psy_14_voice_order.py <live.json> <out.json>
"""
from __future__ import annotations

import copy
import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_LIB = (ROOT / "n8n" / "lib" / "ui_compact.js").read_text(encoding="utf-8")
MARK = "step 3f voice order"
GRADES_TEXT = "Как вспомнилось? Оцените кнопкой ниже или напишите цифру 1–4."

KB_JS = f"""// ---- {MARK}: grades + «⋯ Действия» to carry under the audio (ui_compact users only) ----
const __ui = (function () {{ const module = {{ exports: {{}} }};
{UI_LIB}
return module.exports; }})();
const j = $('In — From psy_08').first().json || {{}};
const d = $input.first().json || {{}};
let kb = null;
let strip = null;
try {{
  const cb = j.cb_message || null;
  if (j.ui_compact === true && cb && cb.message_id != null && typeof cb.text === 'string' && cb.text) {{
    const rows = __ui.rowsOf(cb.markup);
    const rate = rows.filter((r) => r.length === 2 && r.every((b) => /^exam:rate:[1-4]:\\d{{1,4}}$/.test(b.callback_data)));
    const tg = rows.flat().find((b) => __ui.TOGGLE_RE.test(b.callback_data));
    const tap = tg ? __ui.parseToggle(tg.callback_data) : null;
    const more = tap ? __ui.toggleId('more', tap.mask, tap.idx) : null;
    if (rate.length === 2 && more) {{
      kb = [...rate.map((r) => r.map((b) => ({{ text: b.text, callback_data: b.callback_data }}))), [{{ text: __ui.MORE_LABEL, callback_data: more }}]];
      strip = {{ chat_id: String(d.chat_id || j.chat_id || ''), message_id: Number(cb.message_id),
        text_html: __ui.entitiesToHtml(cb.text, cb.entities), kb }};
    }}
  }}
}} catch (_e) {{ kb = null; strip = null; }}
return [{{ json: {{ ...d, has_kb: !!strip, strip }} }}];
"""

STRIP_JS = f"""// {MARK}: after the audio was really sent, hand over the old keyboard (otherwise nothing)
const k = $('Run — Voice Kb').first().json || {{}};
const r = $input.first().json || {{}};
const sent = r.error === undefined && (r.message_id != null || (r.result && r.result.message_id != null) || !!r.audio);
if (!k.has_kb || !k.strip || !sent) return [];
return [{{ json: k.strip }}];
"""

OLD_REFUSE = "Не нашёл этот вопрос. Откройте его заново из экзамена."
NEW_REFUSE = "Этот вопрос не найден. Откройте его заново из экзамена."


def uid() -> str:
    return str(uuid.uuid4())


def patch(wf: dict) -> dict:
    wf = copy.deepcopy(wf)
    N = {n["name"]: n for n in wf["nodes"]}
    if "Run — Voice Kb" in N:
        raise SystemExit("refuse: already patched")
    C = wf["connections"]
    ref = N["Out — Voice Audio"]
    cred = copy.deepcopy(ref["credentials"])

    # gender-neutral refusal text in every node that embeds it
    hits = 0
    for n in wf["nodes"]:
        js = n.get("parameters", {}).get("jsCode")
        if js and OLD_REFUSE in js:
            n["parameters"]["jsCode"] = js.replace(OLD_REFUSE, NEW_REFUSE)
            hits += 1
    if not hits:
        raise SystemExit("refuse: refusal text not found")

    def code(name, js, pos):
        return {"id": uid(), "name": name, "type": "n8n-nodes-base.code", "typeVersion": 2, "position": pos,
                "parameters": {"jsCode": js}}

    x, y = N["Run — Voice Decide"]["position"]
    wf["nodes"] += [
        code("Run — Voice Kb", KB_JS, [x + 110, y]),
        code("Run — Voice Strip Plan", STRIP_JS, [2240, y + 220]),
        {"id": uid(), "name": "Edit — Voice Strip Kb", "type": "n8n-nodes-base.telegram", "typeVersion": 1.2,
         "position": [2460, y + 220], "credentials": copy.deepcopy(cred), "onError": "continueRegularOutput",
         "parameters": {"resource": "message", "operation": "editMessageText", "messageType": "message",
                        "chatId": "={{ $json.chat_id }}", "messageId": "={{ $json.message_id }}",
                        "text": "={{ $json.text_html }}", "replyMarkup": "none",
                        "additionalFields": {"parse_mode": "HTML"}}},
    ]
    SP = "$('Run — Voice Strip Plan').first().json"

    def btn(i, j):
        return {"text": "={{ " + SP + f".kb[{i}][{j}].text }}}}",
                "additionalFields": {"callback_data": "={{ " + SP + f".kb[{i}][{j}].callback_data }}}}"}}

    rows = [{"row": {"buttons": [btn(0, 0), btn(0, 1)]}}, {"row": {"buttons": [btn(1, 0), btn(1, 1)]}},
            {"row": {"buttons": [btn(2, 0)]}}]
    wf["nodes"].append({
        "id": uid(), "name": "Out — Voice Grades", "type": "n8n-nodes-base.telegram", "typeVersion": 1.2,
        "position": [2680, y + 220], "credentials": copy.deepcopy(cred), "onError": "continueRegularOutput",
        "parameters": {"resource": "message", "operation": "sendMessage",
                       "chatId": "={{ " + SP + ".chat_id }}", "text": GRADES_TEXT,
                       "replyMarkup": "inlineKeyboard", "inlineKeyboard": {"rows": rows},
                       "additionalFields": {"appendAttribution": False}}})

    def link(a, b, oi=0):
        C.setdefault(a, {"main": []})
        while len(C[a]["main"]) <= oi:
            C[a]["main"].append([])
        C[a]["main"][oi].append({"node": b, "type": "main", "index": 0})

    # Decide -> Kb -> Switch
    C["Run — Voice Decide"]["main"] = [[{"node": "Run — Voice Kb", "type": "main", "index": 0}]]
    C["Run — Voice Kb"] = {"main": [[{"node": "Switch — Voice Route", "type": "main", "index": 0}]]}
    link("Out — Voice Cached", "Run — Voice Strip Plan")
    link("Out — Voice Audio", "Run — Voice Strip Plan")
    link("Run — Voice Strip Plan", "Edit — Voice Strip Kb")
    link("Edit — Voice Strip Kb", "Out — Voice Grades")
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.load(open(sys.argv[1], encoding="utf-8"))
    json.dump(patch(wf), open(sys.argv[2], "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
