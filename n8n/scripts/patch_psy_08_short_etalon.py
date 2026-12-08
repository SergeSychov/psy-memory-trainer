#!/usr/bin/env python3
"""Patch a LIVE psy_08 export with the short reference answer («суть», step 3f). Refuses if already patched.

Gated by users.ui_compact (the same per-user flag as step 3e). Users without it keep today's behaviour,
except the wording-only gender sweep (applies to everyone).

 * Load — Exam Train Context: items_json carries exam_items.etalon_short (migration 0016; read through
   to_jsonb so the query also works before the migration / after its rollback).
 * Exam session/training modules (every Code node that inlines them): items keep etalon_short;
   etalonMessage shows «Суть» (fallback: the full etalon + «Ключевое») for flag users; typed grades
   (1–4, «не помню», «не вспомнил(а)», «с трудом», «хорошо», «легко») in the grading state for flag users.
 * ui_compact lib (Train Render, UI Toggle): under a grading keyboard «Проверь мой ответ» and «Подробнее»
   also hide behind «⋯ Действия» (mask bits 8/16).
 * Train Render: gender-neutral grade labels for flag users; on «Подробнее» (detail ready) the active buttons of
   the tapped message move under the last detail message and the tapped message loses its keyboard
   (editMessageText with the same text, no markup: new Switch output `strip` → Edit — Train Strip Kb).
 * Gender sweep (everyone): bot texts without gendered forms.

Usage: python3 n8n/scripts/patch_psy_08_short_etalon.py <live.json> <out.json>
"""
from __future__ import annotations

import copy
import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
UI_LIB = (ROOT / "n8n" / "lib" / "ui_compact.js").read_text(encoding="utf-8")
MARK = "step 3f short etalon"
UI_A = "const __ui = (function () { const module = { exports: {} };\n"
UI_B = "\nreturn module.exports; })();"


def once(s: str, old: str, new: str, where: str) -> str:
    n = s.count(old)
    if n != 1:
        raise SystemExit(f"refuse: anchor in {where} found {n} times: {old[:60]!r}")
    return s.replace(old, new)


PRELUDE = f"""// ---- {MARK}: per-user flag (ui_compact) read once for the inlined modules ----
let __UI_SHORT = false;
try {{ __UI_SHORT = $('Run — Route').first().json.ui_compact === true; }} catch (_e) {{ __UI_SHORT = false; }}
"""

ETALON_OLD = """function etalonMessage(state, item) {
  const lines = ['Ваш ответ принят. Эталон:', '', item.etalon || '[эталон не заполнен]'];
  if (item.bullets.length) {"""
ETALON_NEW = f"""function etalonMessage(state, item) {{
  // {MARK}: flag users see «Суть» (3–5 points); no short version → the full etalon as before
  const __short = (typeof __UI_SHORT !== 'undefined' && __UI_SHORT && item.etalon_short) ? String(item.etalon_short).trim() : '';
  if (__short) {{
    const rowsS = ratingRows(state.index);
    if (state.checks_used < MAX_CHECKS && !state.check_requested) {{
      rowsS.push([{{ id: BTN.check(state.index), label: 'Проверь мой ответ' }}]);
    }}
    const textS = ['Ответ принят. Суть:', '', __short, '', T.ratingHelpShort].join('\\n');
    return mk(state.to, textS, {{ buttons: withFlagRow(state, rowsS), expect: null }});
  }}
  const lines = ['Ваш ответ принят. Эталон:', '', item.etalon || '[эталон не заполнен]'];
  if (item.bullets.length) {{"""

T_OLD = "  ratingHelp: 'Оцените, насколько удалось вспомнить: 1 — не вспомнилось, 2 — с трудом, 3 — хорошо, 4 — легко.',\n});"
T_NEW = ("  ratingHelp: 'Оцените, насколько удалось вспомнить: 1 — не вспомнилось, 2 — с трудом, 3 — хорошо, 4 — легко.',\n"
         "  ratingHelpShort: 'Как вспомнилось? Оцените кнопкой ниже или напишите цифру 1–4.',\n"
         "  rateFirstShort: 'Оцените, как вспомнилось: кнопкой под ответом или цифрой 1–4 («не помню», «с трудом», «хорошо», «легко»).',\n"
         "});")

STEP_OLD = """  if (event.kind === 'text') {
    if (state.phase === 'question') return submitOwnWords(state, event.text, c);
    return out(state, [mk(to, state.phase === 'etalon' ? T.rateFirst : T.nextFirst)]);"""
STEP_NEW = f"""  if (event.kind === 'text') {{
    if (state.phase === 'question') return submitOwnWords(state, event.text, c);
    // {MARK}: typed grade in the grading state (flag users)
    if (state.phase === 'etalon' && typeof __UI_SHORT !== 'undefined' && __UI_SHORT) {{
      const r = typedRating(event.text);
      if (r) return applySelfRating(state, r, c);
      return out(state, [mk(to, T.rateFirstShort)]);
    }}
    return out(state, [mk(to, state.phase === 'etalon' ? T.rateFirst : T.nextFirst)]);"""

TYPED_FN = f"""
// {MARK}: «3», «хорошо», «Не вспомнил(а)» → 1..4 (case-insensitive, trimmed, ё = е, emoji/punctuation around ignored)
function typedRating(text) {{
  const s = String(text == null ? '' : text).toLowerCase().replace(/ё/g, 'е')
    .replace(/^[^a-zа-я0-9]+/u, '').replace(/[\\s.!?,;:…]+$/u, '').replace(/\\s+/g, ' ').trim();
  if (/^[1-4]$/.test(s)) return Number(s);
  const map = {{ 'не помню': 1, 'не вспомнил': 1, 'не вспомнила': 1, 'не вспомнил(а)': 1, 'не вспомнила(а)': 1,
    'не вспомнилось': 1, 'с трудом': 2, 'хорошо': 3, 'легко': 4 }};
  return map[s] || null;
}}

function step(state, rawEvent, ctx = {{}}) {{"""

GENDER = [
    ("'Сессию остановил. Когда будете готовы", "'Сессия остановлена. Когда будете готовы"),
    ("'Подготовку остановил. Когда будете готовы", "'Подготовка остановлена. Когда будете готовы"),
    ("'Не понял. Нажмите кнопку внизу или «Справка».'", "'Не получилось разобрать сообщение. Нажмите кнопку внизу или «Справка».'"),
    ("'Не нашёл этот вопрос. Откройте его заново из экзамена.'", "'Этот вопрос не найден. Откройте его заново из экзамена.'"),
]

RENDER_OLD = "// step 3e compact ui: secondary buttons behind «⋯ Действия»"
RENDER_NEW = f"""// ---- {MARK} (ui_compact users): «Подробнее» moves the active buttons under the last message ----
let __stripKb = null;
let __flagUser = false;
try {{ __flagUser = $('Run — Route').first().json.ui_compact === true; }} catch (_e) {{ __flagUser = false; }}
if (__flagUser && DETAIL_WIRED && st.show_detail && st.show_detail.item_id) {{
  try {{
    let dRow = null;
    try {{ const d = $('DB — Exam Detail Item').first(); dRow = d && d.json; }} catch (_e) {{ dRow = null; }}
    const ready = __mods['exam_training'].resolveDetailClick(dRow || {{}}).action === 'send';
    const nrm = $('Run — Normalize').first().json || {{}};
    const cb = nrm.cb_message || null;
    const idx = Number(st.show_detail.index);
    const ps = st.persist || {{}};
    const current = Number(ps.cursor) === idx && ['awaiting_rating', 'awaiting_next'].includes(String(ps.status));
    if (ready && current && cb && cb.message_id != null && typeof cb.text === 'string' && cb.text && list.length) {{
      let rows = __ui.rowsOf(cb.markup);
      const tg = rows.flat().find((b) => /^ui:more:/.test(b.callback_data));
      if (tg) rows = __ui.toggledRows(cb.markup, __ui.parseToggle(tg.callback_data)) || rows;
      const moved = rows
        .map((r) => r.filter((b) => !__ui.TOGGLE_RE.test(b.callback_data) && !/^exam:(more|voice)/.test(b.callback_data)))
        .filter((r) => r.length)
        .map((r) => r.map((b) => ({{ label: b.text, id: b.callback_data }})));
      const activeRe = new RegExp('^exam:(rate:[1-4]|next):' + idx + '$');
      if (moved.some((r) => r.some((b) => activeRe.test(b.id)))) {{
        const last = list[list.length - 1];
        const extra = Array.isArray(last.buttons) ? last.buttons.filter((r) => Array.isArray(r) && r.length) : [];
        list = [...list.slice(0, -1), {{ ...last, buttons: [...moved, ...extra] }}];
        __stripKb = {{ chat_id: String(st.chat_id), message_id: Number(cb.message_id),
          text_html: __ui.entitiesToHtml(cb.text, cb.entities) }};
      }}
    }}
  }} catch (_e) {{ __stripKb = null; }}
}}
// {MARK}: gender-neutral grade labels (callbacks unchanged)
if (__flagUser) {{
  const NEUTRAL = {{ 1: '😶 Не помню', 2: '😐 С трудом', 3: '🙂 Хорошо', 4: '😎 Легко' }};
  list = list.map((m) => (m && Array.isArray(m.buttons) ? {{ ...m, buttons: m.buttons.map((r) => (Array.isArray(r)
    ? r.map((b) => {{ const x = b && /^exam:rate:([1-4])(?::\\d{{1,4}})?$/.exec(String(b.id || '')); return x ? {{ ...b, label: NEUTRAL[x[1]] }} : b; }})
    : r)) }} : m));
}}
// step 3e compact ui: secondary buttons behind «⋯ Действия»"""

RET_OLD = "return rendered.map((row) => ({ json: row }));"
RET_NEW = (f"// {MARK}: the tapped message loses its keyboard first (Switch output `strip`)\n"
           "const __strip = __stripKb ? [{ json: { ...__stripKb, keyboard_variant: 'strip', out_text: '', keyboard: null, kb_rows: 0 } }] : [];\n"
           "return [...__strip, ...rendered.map((row) => ({ json: row }))];")


def uid() -> str:
    return str(uuid.uuid4())


def patch(wf: dict) -> dict:
    wf = copy.deepcopy(wf)
    nodes = {n["name"]: n for n in wf["nodes"]}
    if any(MARK in (n.get("parameters", {}).get("jsCode") or "") for n in wf["nodes"]):
        raise SystemExit("refuse: already patched")

    # 1. context query
    q = nodes["Load — Exam Train Context"]["parameters"]["query"]
    q = once(q, "      i.etalon,\n", "      i.etalon,\n      to_jsonb(i) ->> 'etalon_short' AS etalon_short,\n", "context query")
    nodes["Load — Exam Train Context"]["parameters"]["query"] = q

    # 2. Code nodes
    touched = []
    for n in wf["nodes"]:
        p = n.get("parameters", {})
        js = p.get("jsCode")
        if not js:
            continue
        orig = js
        if "    etalon: clean(raw.etalon, 1500),\n" in js:
            js = once(js, "    etalon: clean(raw.etalon, 1500),\n",
                      "    etalon: clean(raw.etalon, 1500),\n    etalon_short: clean(raw.etalon_short, 1200) || null,\n", n["name"])
        if "    etalon: row.etalon,\n" in js:
            js = once(js, "    etalon: row.etalon,\n",
                      "    etalon: row.etalon,\n    etalon_short: row.etalon_short == null ? null : row.etalon_short,\n", n["name"])
        if "function etalonMessage(state, item) {" in js:
            js = once(js, ETALON_OLD, ETALON_NEW, n["name"])
            js = once(js, T_OLD, T_NEW, n["name"])
            js = once(js, STEP_OLD, STEP_NEW, n["name"])
            js = once(js, "\nfunction step(state, rawEvent, ctx = {}) {", TYPED_FN, n["name"])
        if UI_A in js:
            s = js.index(UI_A) + len(UI_A)
            e = js.index(UI_B, s)
            js = js[:s] + UI_LIB + js[e:]
        if n["name"] == "Run — Exam Train Step":
            js = PRELUDE + js
        if n["name"] == "Run — Train Render":
            js = once(js, RENDER_OLD, RENDER_NEW, n["name"])
            js = once(js, RET_OLD, RET_NEW, n["name"])
        for old, new in GENDER:
            js = js.replace(old, new)
        if js != orig:
            p["jsCode"] = js
            touched.append(n["name"])
    for must in ("Run — Exam Train Step", "Run — Train Render", "Run — UI Toggle", "Run — Route"):
        if must not in touched:
            raise SystemExit(f"refuse: {must} not patched")

    # 3. Switch IF — Train Kb: rule `strip` before the fallback, its own Edit node
    sw = nodes["IF — Train Kb"]
    rules = sw["parameters"]["rules"]["values"]
    if (sw["parameters"].get("options") or {}).get("fallbackOutput") != "extra":
        raise SystemExit("refuse: IF — Train Kb fallback is not 'extra'")
    tpl = copy.deepcopy(rules[0])
    tpl["outputKey"] = "strip"
    tpl["conditions"]["conditions"][0]["id"] = uid()
    tpl["conditions"]["conditions"][0]["rightValue"] = "strip"
    k = len(rules)
    rules.append(tpl)
    outs = wf["connections"]["IF — Train Kb"]["main"]
    if len(outs) != k + 1:
        raise SystemExit("refuse: IF — Train Kb outputs do not match rules + fallback")
    outs.insert(k, [{"node": "Edit — Train Strip Kb", "type": "main", "index": 0}])
    ref = nodes["Out — Train (ad)"]
    x, y = ref["position"]
    wf["nodes"].append({
        "id": uid(), "name": "Edit — Train Strip Kb", "type": "n8n-nodes-base.telegram",
        "typeVersion": ref["typeVersion"], "position": [x, y - 220],
        "credentials": copy.deepcopy(ref["credentials"]),
        "parameters": {"resource": "message", "operation": "editMessageText", "messageType": "message",
                       "chatId": "={{ $json.chat_id }}", "messageId": "={{ $json.message_id }}",
                       "text": "={{ $json.text_html }}", "replyMarkup": "none",
                       "additionalFields": {"parse_mode": "HTML"}},
        "onError": "continueRegularOutput",
    })
    nxt = wf["connections"]["Out — Train (ad)"]["main"][0][0]["node"]
    wf["connections"]["Edit — Train Strip Kb"] = {"main": [[{"node": nxt, "type": "main", "index": 0}]]}
    print("patched code nodes:", ", ".join(touched))
    return wf


def main() -> None:
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    wf = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
    out = patch(wf)
    Path(sys.argv[2]).write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print("wrote", sys.argv[2])


if __name__ == "__main__":
    main()
