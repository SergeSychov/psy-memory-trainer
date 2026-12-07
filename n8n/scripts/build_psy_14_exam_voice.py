#!/usr/bin/env python3
"""Build psy_14_exam_voice: «🎧 Послушать» for the «Подробнее» text (step 3d).

Called only from psy_08 (Execute Workflow, action exam_voice). Flow:
  ack callback -> DB claim (flag, owner, cache, monthly limit) ->
    cached:   Telegram sendAudio by file_id
    generate: «Собираю голосовое…» -> HTTP psy-tts /synthesize (store) ->
              Telegram sendAudio by one-time URL (Worker route -> psy_15_voice_file) ->
              DB finish (store file_id) | DB fail (refund)
    refuse:   short text
Why a URL and not a binary upload: from the VPS, Telegram is reached through a Cloudflare
proxy that stalls after ~16 KB, so Telegram downloads the MP3 itself: Cloudflare Worker route /<secret>/voice/<32hex>.mp3 -> psy_15 -> psy-tts.
sendAudio, not sendVoice: the n8n Telegram node has no sendVoice operation and the bot
token must stay inside the n8n credential.

The public webhook base is NOT in git: the JSON keeps the placeholder __VOICE_FILE_BASE__
(psy_14) and __VOICE_FILE_PATH__ (psy_15); the private import substitutes them.

Usage:
  python3 n8n/scripts/build_psy_14_exam_voice.py --local   # writes psy_14_exam_voice.json + psy_15_voice_file.json
"""
from __future__ import annotations

import json
import sys
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
LIB = ROOT / "n8n" / "lib" / "exam_voice.js"
OUT = ROOT / "n8n" / "workflows" / "psy_14_exam_voice.json"
OUT15 = ROOT / "n8n" / "workflows" / "psy_15_voice_file.json"
FILE_BASE = "__VOICE_FILE_BASE__"   # public Worker route base, <host>/<secret>/voice (file name appended), private import only
FILE_PATH = "__VOICE_FILE_PATH__"   # <secret path>, private import only
TTS_FILES = "http://psy-tts:8080/files/"

WF_NAME = "psy_14_exam_voice"
TTS_URL = "http://psy-tts:8080/synthesize"
PG = {"postgres": {"id": "fVodKFRegu3319i0", "name": "psy Supabase (psy_n8n)"}}
TG = {"telegramApi": {"id": "xxaZ5HTQ7zihMvte", "name": "TelegramStudy"}}
TTS = {"httpBearerAuth": {"id": "bYw9YGt0CqLr0LVu", "name": "psy TTS token"}}

NS = uuid.UUID("7f9e1c52-4b1a-4f0e-9a51-14e0a1c0d014")


def nid(name: str) -> str:
    return str(uuid.uuid5(NS, name))


def lib_src() -> str:
    return LIB.read_text(encoding="utf-8")


def node(name, typ, ver, pos, params, creds=None, **extra):
    n = {"id": nid(name), "name": name, "type": typ, "typeVersion": ver, "position": pos, "parameters": params}
    if creds:
        n["credentials"] = creds
    n.update(extra)
    return n


def code(name, pos, js):
    return node(name, "n8n-nodes-base.code", 2, pos, {"jsCode": js})


def pg(name, pos, query, repl):
    return node(name, "n8n-nodes-base.postgres", 2.6, pos,
                {"operation": "executeQuery", "query": query, "options": {"queryReplacement": repl}},
                PG, alwaysOutputData=True)


def tg(name, pos, params):
    return node(name, "n8n-nodes-base.telegram", 1.2, pos, params, TG, onError="continueRegularOutput")


def cond(name, pos, expr):
    return node(name, "n8n-nodes-base.if", 2.2, pos, {
        "conditions": {
            "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
            "conditions": [{"id": nid(name + ":c"), "leftValue": expr, "rightValue": "true",
                            "operator": {"type": "string", "operation": "equals"}}],
            "combinator": "and"}})


D = "$('Run — Voice Decide').first().json"
P = "$('Run — Voice Plan').first().json"

PLAN_JS = lib_src() + r"""
// ---- glue: input from psy_08 Run — Route (action exam_voice) ----
const j = $input.first().json || {};
const item = parseVoiceCallback(VOICE_CB_PREFIX + String(j.voice_item_id || '').toLowerCase());
return [{ json: {
  chat_id: String(j.chat_id || ''),
  user_id: String(j.user_id || ''),
  callback_query_id: String(j.callback_query_id || ''),
  item_id: item || '',
  voice: VOICE_ID,
  model_version: VOICE_MODEL_VERSION,
} }];
"""

DECIDE_JS = lib_src() + r"""
// ---- glue ----
const plan = $('Run — Voice Plan').first().json;
const claim = $input.first().json || {};
return [{ json: decideVoice(plan, claim) }];
"""

RESULT_JS = lib_src() + r"""
// ---- glue: Telegram sendAudio output -> file_id ----
const d = $('Run — Voice Decide').first().json;
const r = voiceResult($input.first().json || {});
return [{ json: { ...d, detail_text: undefined, ...r } }];
"""

RESULT_JS = RESULT_JS.replace("return [{ json: { ...d, detail_text: undefined, ...r } }];",
    "const syn = $('HTTP — TTS Synthesize').first().json || {};\n"
    "if (r.ok && r.bytes == null) r.bytes = syn.bytes == null ? null : Number(syn.bytes);\n"
    "if (r.ok && r.duration_s == null) r.duration_s = syn.duration_s == null ? null : Number(syn.duration_s);\n"
    "return [{ json: { ...d, detail_text: undefined, ...r } }];")

TTS_ERR_JS = r"""
const d = $('Run — Voice Decide').first().json;
const j = $input.first().json || {};
const err = (j.error && (j.error.message || j.error)) || 'tts returned no audio';
return [{ json: { ...d, detail_text: undefined, ok: false, error: String(err).slice(0, 300) } }];
"""

CLAIM_SQL = ("SELECT c.action, c.reason, c.tg_file_id, c.text_hash, c.detail_text, c.ordinal, c.quota_left "
             "FROM psy.claim_exam_voice(NULLIF($1::text, '')::uuid, NULLIF($2::text, '')::uuid, $3::text, $4::text) c;")
FINISH_SQL = ("SELECT psy.finish_exam_voice($1::text, $2::text, $3::text, $4::text, "
              "NULLIF($5::text, '')::numeric, NULLIF($6::text, '')::integer) AS finished;")
FAIL_SQL = ("SELECT psy.fail_exam_voice($1::text, $2::text, $3::text, NULLIF($4::text, '')::uuid, $5::text) AS failed;")


def build() -> dict:
    nodes = [
        node("In — From psy_08", "n8n-nodes-base.executeWorkflowTrigger", 1, [0, 300], {}),
        code("Run — Voice Plan", [220, 300], PLAN_JS),
        tg("Ack — Voice", [440, 300], {
            "resource": "callback", "operation": "answerQuery",
            "queryId": f"={{{{ {P}.callback_query_id }}}}", "additionalFields": {}}),
        pg("DB — Claim Voice", [660, 300], CLAIM_SQL,
           f"={{{{ [ {P}.user_id || '', {P}.item_id || '', {P}.voice, {P}.model_version ] }}}}"),
        code("Run — Voice Decide", [880, 300], DECIDE_JS),
        node("Switch — Voice Route", "n8n-nodes-base.switch", 3.2, [1100, 300], {
            "rules": {"values": [
                {"conditions": {"options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                                "conditions": [{"id": nid("sw:" + k), "leftValue": "={{ $json.route }}", "rightValue": k,
                                                "operator": {"type": "string", "operation": "equals"}}],
                                "combinator": "and"},
                 "renameOutput": True, "outputKey": k}
                for k in ("cached", "generate", "refuse")]},
            "options": {"fallbackOutput": "extra"}}),
        tg("Out — Voice Cached", [1340, 100], {
            "resource": "message", "operation": "sendAudio",
            "chatId": "={{ $json.chat_id }}", "binaryData": False, "file": "={{ $json.file_id }}",
            "additionalFields": {"caption": "={{ $json.caption }}", "title": "={{ $json.title }}",
                                 "performer": "Экзамен"}}),
        tg("Out — Voice Wait", [1340, 300], {
            "resource": "message", "operation": "sendMessage",
            "chatId": "={{ $json.chat_id }}", "text": "={{ $json.message }}",
            "additionalFields": {"appendAttribution": False}}),
        node("HTTP — TTS Synthesize", "n8n-nodes-base.httpRequest", 4.2, [1560, 300], {
            "method": "POST", "url": TTS_URL,
            "authentication": "genericCredentialType", "genericAuthType": "httpBearerAuth",
            "sendBody": True, "contentType": "json", "specifyBody": "json",
            "jsonBody": f"={{{{ JSON.stringify({{ text: {D}.detail_text, format: 'mp3', store: true }}) }}}}",
            "options": {"timeout": 240000}},
            TTS, onError="continueRegularOutput", retryOnFail=False),
        cond("IF — TTS Ok", [1780, 300], "={{ String(!!($json.ok && $json.file_token && $json.file_name)) }}"),
        tg("Out — Voice Audio", [2000, 200], {
            "resource": "message", "operation": "sendAudio",
            "chatId": f"={{{{ {D}.chat_id }}}}", "binaryData": False,
            "file": "={{ '" + FILE_BASE + "/' + $json.file_name }}",
            "additionalFields": {"caption": f"={{{{ {D}.caption }}}}", "title": f"={{{{ {D}.title }}}}",
                                 "performer": "Экзамен", "duration": "={{ Math.round(Number($json.duration_s) || 0) }}"}}),
        code("Run — Voice Result", [2220, 200], RESULT_JS),
        node("HTTP — TTS Drop File", "n8n-nodes-base.httpRequest", 4.2, [2440, 0], {
            "method": "DELETE",
            "url": "={{ '" + TTS_FILES + "' + $('HTTP — TTS Synthesize').first().json.file_token }}",
            "authentication": "genericCredentialType", "genericAuthType": "httpBearerAuth",
            "options": {"timeout": 10000}}, TTS, onError="continueRegularOutput"),
        code("Run — TTS Error", [2000, 420], TTS_ERR_JS),
        cond("IF — Voice Sent", [2440, 200], "={{ String(!!$json.ok) }}"),
        pg("DB — Finish Voice", [2660, 100], FINISH_SQL,
           "={{ [ $json.text_hash, $json.voice, $json.model_version, $json.file_id, "
           "$json.duration_s == null ? '' : String($json.duration_s), $json.bytes == null ? '' : String($json.bytes) ] }}"),
        pg("DB — Fail Voice", [2660, 420], FAIL_SQL,
           "={{ [ $json.text_hash, $json.voice, $json.model_version, $json.user_id || '', String($json.error || '') ] }}"),
        tg("Out — Voice Failed", [2880, 420], {
            "resource": "message", "operation": "sendMessage",
            "chatId": f"={{{{ {D}.chat_id }}}}",
            "text": "Не получилось собрать голосовое 😕 Попробуйте нажать «🎧 Послушать» ещё раз чуть позже.",
            "additionalFields": {"appendAttribution": False}}),
        tg("Out — Voice Refuse", [1340, 500], {
            "resource": "message", "operation": "sendMessage",
            "chatId": "={{ $json.chat_id }}", "text": "={{ $json.message }}",
            "additionalFields": {"appendAttribution": False}}),
    ]

    def c(*targets):
        return [[{"node": t, "type": "main", "index": 0} for t in targets]]

    conns = {
        "In — From psy_08": {"main": c("Run — Voice Plan")},
        "Run — Voice Plan": {"main": c("Ack — Voice")},
        "Ack — Voice": {"main": c("DB — Claim Voice")},
        "DB — Claim Voice": {"main": c("Run — Voice Decide")},
        "Run — Voice Decide": {"main": c("Switch — Voice Route")},
        "Switch — Voice Route": {"main": [c("Out — Voice Cached")[0], c("Out — Voice Wait")[0], c("Out — Voice Refuse")[0], []]},
        "Out — Voice Wait": {"main": c("HTTP — TTS Synthesize")},
        "HTTP — TTS Synthesize": {"main": c("IF — TTS Ok")},
        "IF — TTS Ok": {"main": [c("Out — Voice Audio")[0], c("Run — TTS Error")[0]]},
        "Out — Voice Audio": {"main": c("Run — Voice Result")},
        "Run — Voice Result": {"main": c("IF — Voice Sent", "HTTP — TTS Drop File")},
        "Run — TTS Error": {"main": c("DB — Fail Voice")},
        "IF — Voice Sent": {"main": [c("DB — Finish Voice")[0], c("DB — Fail Voice")[0]]},
        "DB — Fail Voice": {"main": c("Out — Voice Failed")},
    }
    return {"name": WF_NAME, "nodes": nodes, "connections": conns,
            "settings": {"executionOrder": "v1", "timezone": "Europe/Moscow"}, "active": False}


CHECK_FILE_JS = r"""
const q = ($input.first().json || {}).query || {};
const f = String(q.f || '').toLowerCase();
const ok = /^[0-9a-f]{32}\.mp3$/.test(f);
return [{ json: { ok, token: ok ? f.slice(0, 32) : '' } }];
"""


def build15() -> dict:
    nodes = [
        node("In — Voice File", "n8n-nodes-base.webhook", 2, [0, 300], {
            "httpMethod": "GET", "path": FILE_PATH, "responseMode": "responseNode", "options": {}},
            webhookId=nid("psy_15:webhook")),
        code("Run — Check File", [220, 300], CHECK_FILE_JS),
        cond("IF — File Name Ok", [440, 300], "={{ String(!!$json.ok) }}"),
        node("HTTP — TTS File", "n8n-nodes-base.httpRequest", 4.2, [660, 200], {
            "method": "GET", "url": "={{ '" + TTS_FILES + "' + $json.token }}",
            "authentication": "genericCredentialType", "genericAuthType": "httpBearerAuth",
            "options": {"timeout": 20000,
                        "response": {"response": {"responseFormat": "file", "outputPropertyName": "data"}}}},
            TTS, onError="continueRegularOutput"),
        cond("IF — Has Audio", [880, 200], "={{ String(!!($binary && $binary.data)) }}"),
        node("Respond — Audio", "n8n-nodes-base.respondToWebhook", 1.1, [1100, 100], {
            "respondWith": "binary", "inputDataFieldName": "data",
            "options": {"responseHeaders": {"entries": [
                {"name": "Content-Type", "value": "audio/mpeg"},
                {"name": "Cache-Control", "value": "no-store"}]}}}),
        node("Respond — Not Found", "n8n-nodes-base.respondToWebhook", 1.1, [1100, 400], {
            "respondWith": "text", "responseBody": "not found", "options": {"responseCode": 404}}),
    ]

    def c(*targets):
        return [[{"node": t, "type": "main", "index": 0} for t in targets]]

    conns = {
        "In — Voice File": {"main": c("Run — Check File")},
        "Run — Check File": {"main": c("IF — File Name Ok")},
        "IF — File Name Ok": {"main": [c("HTTP — TTS File")[0], c("Respond — Not Found")[0]]},
        "HTTP — TTS File": {"main": c("IF — Has Audio")},
        "IF — Has Audio": {"main": [c("Respond — Audio")[0], c("Respond — Not Found")[0]]},
    }
    return {"name": "psy_15_voice_file", "nodes": nodes, "connections": conns,
            "settings": {"executionOrder": "v1", "timezone": "Europe/Moscow",
                         "saveDataSuccessExecution": "none", "saveManualExecutions": False},
            "active": False}


def main() -> int:
    if "--local" not in sys.argv:
        print("refusing: run with --local (writes the JSON only, never touches n8n)", file=sys.stderr)
        return 2
    wf = build()
    OUT.write_text(json.dumps(wf, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)} ({len(wf['nodes'])} nodes)")
    wf15 = build15()
    OUT15.write_text(json.dumps(wf15, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"wrote {OUT15.relative_to(ROOT)} ({len(wf15['nodes'])} nodes)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
