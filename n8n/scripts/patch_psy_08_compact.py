#!/usr/bin/env python3
"""Patch a LIVE psy_08 export with the compact UI (step 3e). Idempotent (refuses if already patched).

 * Load — User Session: reads users.ui_compact (migration 0015); Route puts it into `base`.
 * Normalize: «☰ Меню» label -> /menu; exposes the callback's message (id, text, entities, markup).
 * Route: /menu -> action ui_menu, ui:more|less:* -> action ui_toggle (only when ui_compact).
 * Switch Action: two new rules + nodes: Out — UI Menu (inline menu:* keyboard) and the toggle chain
   (Run — UI Toggle -> Ack -> IF -> Switch by keyboard shape -> Edit — UI Markup <shape>: editMessageText with
   the same text and the new markup; the Telegram node resolves expressions only per button, hence one node per shape).
 * Train Render: compactList() on the outgoing list when ui_compact.
 * Bottom reply keyboards (22 Out nodes): each gets an IF + twin; ui_compact users get one slim «☰ Меню» row.
Everything is gated by ui_compact; users with the flag off take the old nodes unchanged.

Usage: python3 n8n/scripts/patch_psy_08_compact.py <live.json> <out.json>
"""
from __future__ import annotations

import copy
import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIB = (ROOT / "n8n" / "lib" / "ui_compact.js").read_text(encoding="utf-8")
MARK = "step 3e compact ui"
TG: dict = {}  # filled from the live export (the credential the existing Telegram nodes already use)

LIB_INLINE = (f"// ---- {MARK}: n8n/lib/ui_compact.js (inlined) ----\n"
              "const __ui = (function () { const module = { exports: {} };\n" + LIB +
              "\nreturn module.exports; })();\n")


def once(s: str, old: str, new: str, where: str) -> str:
    n = s.count(old)
    if n != 1:
        raise SystemExit(f"refuse: anchor in {where} found {n} times")
    return s.replace(old, new)


def uid() -> str:
    return str(uuid.uuid4())


def if_node(name, pos, expr):
    return {"id": uid(), "name": name, "type": "n8n-nodes-base.if", "typeVersion": 2.2, "position": pos,
            "parameters": {"conditions": {
                "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                "conditions": [{"id": uid(), "leftValue": expr, "rightValue": "true",
                                "operator": {"type": "string", "operation": "equals"}}],
                "combinator": "and"}}}


ROUTE_BLOCK = f"""// ---- {MARK}: /menu and the «⋯ Действия» toggle (only users with ui_compact) ----
{{
  const __cd = norm.update_type === 'callback' ? String(norm.callback_data || '') : '';
  if (/^ui:(more|less):/.test(__cd)) {{
    if (!base.ui_compact) return reply('stale', '');
    return reply('ui_toggle', '', {{ callback_data: __cd, cb_message: norm.cb_message || null }});
  }}
  if (base.ui_compact && norm.command === '/menu') return reply('ui_menu', '');
}}
"""


def toggle_shapes() -> list[str]:
    """Row-length shapes a «⋯ Действия» message can have: collapsed (ends with the single «Ещё» row) and expanded
    (kept rows + 1..3 secondary rows + «Свернуть»). Collapsed shapes are the renderer's existing variants."""
    variants = ["2,2,1", "2,2,1,1,1", "2,2,1,1", "1,1,1", "1,1", "1"]  # those that can end with the «Ещё» row
    out = list(variants)
    for v in variants:
        base = [int(n) for n in v.split(",")][:-1]
        for k in (1, 2, 3):
            sh = ",".join(str(n) for n in base + [1] * (k + 1))
            if sh not in out:
                out.append(sh)
    return out


def patch(wf: dict) -> dict:
    if MARK in json.dumps(wf, ensure_ascii=False):
        raise SystemExit("refuse: already patched")
    N = {n["name"]: n for n in wf["nodes"]}
    C = wf["connections"]
    TG.clear()
    TG.update(copy.deepcopy(N["Out — help"]["credentials"]))

    # 1. user flag
    q = N["Load — User Session"]["parameters"]
    q["query"] = once(q["query"], "  COALESCE(u.is_system_admin, false) AS is_system_admin,\n",
                      "  COALESCE(u.is_system_admin, false) AS is_system_admin,\n"
                      "  COALESCE(u.ui_compact, false) AS ui_compact,\n", "Load — User Session")

    # 2. Normalize
    nm = N["Run — Normalize"]["parameters"]
    js = once(nm["jsCode"], "  'справка': '/help',\n};", "  'справка': '/help',\n  '☰ меню': '/menu',\n};", "Normalize labels")
    js = once(js, "    callback_query_id,\n    from_username:",
              "    callback_query_id,\n"
              "    cb_message: (cq && cq.message) ? { message_id: cq.message.message_id, text: cq.message.text || null,\n"
              "      entities: cq.message.entities || [], markup: cq.message.reply_markup || null } : null,\n"
              "    from_username:", "Normalize output")
    nm["jsCode"] = js

    # 3. Route
    rt = N["Run — Route"]["parameters"]
    js = once(rt["jsCode"], "  is_system_admin: isSystemAdmin,\n",
              "  is_system_admin: isSystemAdmin,\n"
              "  ui_compact: userRow.ui_compact === true || userRow.ui_compact === 't',\n", "Route base")
    anchor = "// ---- step 3d voice"
    js = once(js, anchor, ROUTE_BLOCK + anchor, "Route insert")
    rt["jsCode"] = js

    # 4. Train Render
    tr = N["Run — Train Render"]["parameters"]
    js = once(tr["jsCode"], "const DETAIL_WIRED = true;", LIB_INLINE + "const DETAIL_WIRED = true;", "Train Render lib")
    js = once(js, "const rendered = renderOutgoing(list, st.chat_id,",
              f"// {MARK}: secondary buttons behind «⋯ Действия» (only ui_compact users; unsupported shapes stay as they were)\n"
              "try {\n"
              "  if ($('Run — Route').first().json.ui_compact === true) {\n"
              "    list = __ui.compactList(list, (rows) => __mods['exam_training'].keyboardVariant(rows) !== 'plain');\n"
              "  }\n"
              "} catch (_e) { /* keep the full keyboard */ }\n"
              "const rendered = renderOutgoing(list, st.chat_id,", "Train Render call")
    tr["jsCode"] = js

    # 5. Switch rules + new nodes
    sw = N["Run — Switch Action"]
    rules = sw["parameters"]["rules"]["values"]
    conns = C["Run — Switch Action"]["main"]
    if len(conns) != len(rules):
        raise SystemExit("refuse: switch fallback is wired")
    x, y = sw["position"]
    new_nodes = []

    def add_rule(key, target):
        r = copy.deepcopy(rules[-1])
        r["conditions"]["conditions"][0]["id"] = uid()
        r["conditions"]["conditions"][0]["rightValue"] = key
        r["outputKey"] = key
        rules.append(r)
        conns.append([{"node": target, "type": "main", "index": 0}])

    menu_rows = [[("Квиз", "menu:quiz"), ("Экзамен", "menu:exam")], [("Добавить лекцию", "menu:new")],
                 [("Стоп", "menu:stop"), ("Справка", "menu:help")]]
    new_nodes.append({
        "id": uid(), "name": "Out — UI Menu", "type": "n8n-nodes-base.telegram", "typeVersion": 1.2,
        "position": [x + 300, y + 1500], "credentials": TG, "onError": "continueRegularOutput",
        "parameters": {
            "resource": "message", "operation": "sendMessage", "chatId": "={{ $json.chat_id }}",
            "text": "Что открыть?", "replyMarkup": "inlineKeyboard",
            "inlineKeyboard": {"rows": [{"row": {"buttons": [
                {"text": t, "additionalFields": {"callback_data": d}} for t, d in r]}} for r in menu_rows]},
            "additionalFields": {"appendAttribution": False}}})
    toggle_js = LIB_INLINE + ("// ---- glue ----\n"
                              "const j = $input.first().json || {};\n"
                              "return [{ json: { ...__ui.planToggle(j), callback_query_id: String(j.callback_query_id || '') } }];\n")
    new_nodes += [
        {"id": uid(), "name": "Run — UI Toggle", "type": "n8n-nodes-base.code", "typeVersion": 2,
         "position": [x + 300, y + 1700], "parameters": {"jsCode": toggle_js}},
        {"id": uid(), "name": "Ack — UI Toggle", "type": "n8n-nodes-base.telegram", "typeVersion": 1.2,
         "position": [x + 520, y + 1700], "credentials": TG, "onError": "continueRegularOutput",
         "parameters": {"resource": "callback", "operation": "answerQuery",
                        "queryId": "={{ $('Run — UI Toggle').first().json.callback_query_id }}", "additionalFields": {}}},
        if_node("IF — UI Toggle Ok", [x + 740, y + 1700], "={{ String($('Run — UI Toggle').first().json.ok === true) }}"),
    ]
    # The Telegram node resolves expressions per button only, so the keyboard is drawn by a fixed-shape node.
    shapes = toggle_shapes()
    sw_rules = []
    for i, shape in enumerate(shapes):
        lens = [int(v) for v in shape.split(",")]
        rows = [{"row": {"buttons": [
            {"text": f"={{{{ $('Run — UI Toggle').first().json.kb[{ri}][{bi}].text }}}}",
             "additionalFields": {"callback_data": f"={{{{ $('Run — UI Toggle').first().json.kb[{ri}][{bi}].callback_data }}}}"}}
            for bi in range(n)]}} for ri, n in enumerate(lens)]
        en = {"id": uid(), "name": f"Edit — UI Markup {shape}", "type": "n8n-nodes-base.telegram", "typeVersion": 1.2,
              "position": [x + 1400, y + 1700 + 120 * i], "credentials": TG, "onError": "continueRegularOutput",
              "parameters": {
                  "resource": "message", "operation": "editMessageText", "messageType": "message",
                  "chatId": "={{ $('Run — UI Toggle').first().json.chat_id }}",
                  "messageId": "={{ $('Run — UI Toggle').first().json.message_id }}",
                  "text": "={{ $('Run — UI Toggle').first().json.text_html }}",
                  "replyMarkup": "inlineKeyboard", "inlineKeyboard": {"rows": rows},
                  "additionalFields": {"parse_mode": "HTML"}}}
        new_nodes.append(en)
        sw_rules.append({"conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
            "conditions": [{"id": uid(), "leftValue": "={{ $('Run — UI Toggle').first().json.shape }}", "rightValue": shape,
                            "operator": {"type": "string", "operation": "equals"}}],
            "combinator": "and"}, "renameOutput": True, "outputKey": shape})
        C.setdefault("Switch — UI Shape", {"main": []})["main"].append(
            [{"node": en["name"], "type": "main", "index": 0}])
    new_nodes.append({"id": uid(), "name": "Switch — UI Shape", "type": "n8n-nodes-base.switch", "typeVersion": 3.2,
                      "position": [x + 1180, y + 1700],
                      "parameters": {"rules": {"values": sw_rules}, "options": {}}})
    C["Run — UI Toggle"] = {"main": [[{"node": "Ack — UI Toggle", "type": "main", "index": 0}]]}
    C["Ack — UI Toggle"] = {"main": [[{"node": "IF — UI Toggle Ok", "type": "main", "index": 0}]]}
    C["IF — UI Toggle Ok"] = {"main": [[{"node": "Switch — UI Shape", "type": "main", "index": 0}], []]}
    add_rule("ui_menu", "Out — UI Menu")
    add_rule("ui_toggle", "Run — UI Toggle")

    # 6. bottom reply keyboards -> slim «☰ Меню» for ui_compact users
    up: dict[str, list[tuple[str, int]]] = {}
    for a, v in C.items():
        for oi, outs in enumerate(v.get("main", [])):
            for t in outs:
                up.setdefault(t["node"], []).append((a, oi))
    targets = [n for n in wf["nodes"] if n["type"] == "n8n-nodes-base.telegram"
               and n["parameters"].get("replyMarkup") == "replyKeyboard"]
    blob = json.dumps([n["parameters"] for n in wf["nodes"]], ensure_ascii=False)
    for n in targets:
        if f"$('{n['name']}')" in blob:
            raise SystemExit(f"refuse: {n['name']} is referenced by expressions")
        name = n["name"]
        ifn = if_node(f"IF — Compact {name}", [n["position"][0] - 220, n["position"][1]],
                      "={{ String($('Run — Route').first().json.ui_compact === true) }}")
        twin = copy.deepcopy(n)
        twin["id"] = uid()
        twin["name"] = f"{name} (compact)"
        twin["position"] = [n["position"][0], n["position"][1] + 140]
        twin["parameters"]["replyKeyboard"] = {"rows": [{"row": {"buttons": [{"text": "☰ Меню", "additionalFields": {}}]}}]}
        for a, oi in up.get(name, []):
            for t in C[a]["main"][oi]:
                if t["node"] == name:
                    t["node"] = ifn["name"]
        C[ifn["name"]] = {"main": [[{"node": twin["name"], "type": "main", "index": 0}],
                                   [{"node": name, "type": "main", "index": 0}]]}
        if name in C:
            C[twin["name"]] = copy.deepcopy(C[name])
        new_nodes += [ifn, twin]

    wf["nodes"].extend(new_nodes)
    return wf


if __name__ == "__main__":
    src, dst = sys.argv[1:3]
    out = patch(json.load(open(src, encoding="utf-8")))
    Path(dst).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"patched -> {dst} ({len(out['nodes'])} nodes)")
