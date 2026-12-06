"""Shared bits for the step-3 (exam mode) workflow builders: psy_11_exam_core, psy_12_exam_dispatcher.

Nothing here talks to n8n or to the network. No secrets: credentials are {id, name} references only.
"""

from __future__ import annotations

import re
from pathlib import Path

from build_psy_01_03 import http, nid

REPO = Path(__file__).resolve().parents[2]
LIB = REPO / "n8n" / "lib"

TG = {"telegramApi": {"id": "xxaZ5HTQ7zihMvte", "name": "TelegramStudy"}}
DEEPSEEK = {"deepSeekApi": {"id": "xyaJwQg88odvtCfC", "name": "DeepSeek account"}}
DEEPSEEK_URL = "https://api.deepseek.com/chat/completions"
QWEN = {"httpHeaderAuth": {"id": "y2pi5kX13sZRHJbM", "name": "Qwen DashScope"}}
# Compatible-mode path only. The workspace host comes from n8n env QWEN_COMPAT_BASE (Init constants), never from git.
QWEN_CHAT_URL = "={{ ($('Run — Init').first().json.constants.critic_compat_base || '').replace(/\\/+$/, '') + '/chat/completions' }}"


def _strip_comments(src: str) -> str:
    """Drop JSDoc blocks and whole-line // comments (the Code node script is embedded 5-6 times)."""
    src = re.sub(r"^[ \t]*/\*\*[\s\S]*?\*/[ \t]*\n", "", src, flags=re.M)
    src = re.sub(r"^[ \t]*//.*\n", "", src, flags=re.M)
    return src


def embed_libs(
    files: tuple[str, ...], expose: dict[str, tuple[str, ...]] | None = None, *, with_header: bool = True
) -> str:
    """Embed n8n/lib files into one Code-node script scope (n8n Code cannot require() project files).

    psy_09 simply strips require/exports because its three libs share no names. The exam libs do
    (lecture_intake and exam_intake both define `step`, `onEffectResult`, `T`, `mk` ...), so each file
    is wrapped in its own function scope with a tiny local `require`; `expose` then pulls the wanted
    names into the Code node's top level. Files must be listed in dependency order.
    """
    # with_header=False: second bundle in the same Code node (the header must be declared once,
    # a repeated `const __mods` is a SyntaxError that kills the whole node)
    parts = [] if not with_header else [
        "const __mods = {};",
        "const __req = (p) => {\n"
        "  const k = String(p).replace(/^\\.\\//, '').replace(/\\.js$/, '');\n"
        "  if (!__mods[k]) throw new Error('embed: missing module ' + k);\n"
        "  return __mods[k];\n"
        "};",
    ]
    have: set[str] = set()
    for name in files:
        src = (LIB / name).read_text(encoding="utf-8")
        # every local require() must be embedded earlier in the same bundle, otherwise the node dies at
        # runtime with "embed: missing module" (compile checks do not see it)
        for dep in re.findall(r"require\(\s*['\"]\./([A-Za-z0-9_]+)(?:\.js)?['\"]\s*\)", src):
            if dep not in have:
                raise ValueError(f"embed_libs: {name} requires ./{dep}, list {dep}.js before it")
        have.add(name[: -len(".js")])
        src = src.replace("'use strict';", "")
        src = _strip_comments(src)
        key = name[: -len(".js")]
        parts.append(
            f"// ---- {name} (embedded from n8n/lib) ----\n"
            f"__mods['{key}'] = (function () {{\n"
            "  const module = { exports: {} };\n"
            "  const exports = module.exports;\n"
            "  const require = __req;\n"
            f"{src.strip()}\n"
            "  return module.exports;\n"
            "})();"
        )
    for key, names in (expose or {}).items():
        parts.append(f"const {{ {', '.join(names)} }} = __mods['{key}'];")
    return "\n\n".join(parts)


def if_bool(name: str, expr: str, x: int, y: int) -> dict:
    """IF on a boolean expression: output 0 = true, output 1 = false."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.if",
        "typeVersion": 2.2,
        "position": [x, y],
        "parameters": {
            "conditions": {
                "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                "conditions": [
                    {
                        "id": nid(),
                        "leftValue": expr,
                        "rightValue": "",
                        "operator": {"type": "boolean", "operation": "true", "singleValue": True},
                    }
                ],
                "combinator": "and",
            }
        },
    }


def switch_equals(name: str, left: str, cases: list[str], x: int, y: int, *, fallback: bool = True) -> dict:
    """Switch with one named output per case (string equals) + optional fallback ('extra') output."""
    values = []
    for case in cases:
        values.append(
            {
                "conditions": {
                    "options": {"caseSensitive": True, "leftValue": "", "typeValidation": "loose"},
                    "conditions": [
                        {
                            "id": nid(),
                            "leftValue": left,
                            "rightValue": case,
                            "operator": {"type": "string", "operation": "equals"},
                        }
                    ],
                    "combinator": "and",
                },
                "renameOutput": True,
                "outputKey": case,
            }
        )
    options = {"fallbackOutput": "extra"} if fallback else {}
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.switch",
        "typeVersion": 3.2,
        "position": [x, y],
        "parameters": {"rules": {"values": values}, "options": options},
    }


def harden(node: dict, *, always: bool = True) -> dict:
    """Errors must not kill the run: continue with the error item; empty result still emits one item."""
    node["onError"] = "continueRegularOutput"
    if always:
        node["alwaysOutputData"] = True
    return node


def deepseek(name: str, x: int, y: int, *, timeout_ms: int = 180000) -> dict:
    """The only way DeepSeek is called: predefined credential deepSeekApi, body from $json.request_body.

    Single regular output: a failed call yields an item with `error` (the Code node after it decides).
    """
    node = http(
        name,
        method="POST",
        url=DEEPSEEK_URL,
        x=x,
        y=y,
        body="={{ JSON.stringify($json.request_body) }}",
        auth="predefinedCredentialType",
        creds=DEEPSEEK,
        node_cred_type="deepSeekApi",
        timeout_ms=timeout_ms,
    )
    node["onError"] = "continueRegularOutput"
    return node


def qwen(name: str, x: int, y: int, *, timeout_ms: int = 180000) -> dict:
    """Qwen critic call: HTTP header cred «Qwen DashScope», URL from Init constants (env), never a host in git."""
    node = http(
        name,
        method="POST",
        url=QWEN_CHAT_URL,
        x=x,
        y=y,
        body="={{ JSON.stringify($json.request_body) }}",
        auth="genericCredentialType",
        creds=QWEN,
        generic_auth="httpHeaderAuth",
        timeout_ms=timeout_ms,
    )
    node["onError"] = "continueRegularOutput"
    return node


def tg_send_plain(name: str, x: int, y: int) -> dict:
    """Plain sendMessage, no keyboard. The text is HTML-escaped by the render node."""
    return {
        "id": nid(),
        "name": name,
        "type": "n8n-nodes-base.telegram",
        "typeVersion": 1.2,
        "position": [x, y],
        "credentials": TG,
        "parameters": {
            "resource": "message",
            "operation": "sendMessage",
            "chatId": "={{ $json.chat_id }}",
            "text": "={{ $json.text }}",
            "additionalFields": {"appendAttribution": False, "parse_mode": "HTML"},
            "replyMarkup": "none",
        },
        "onError": "continueRegularOutput",
    }


# One DeepSeek response -> content + usage row for psy.llm_usage (peak prices, conservative).
PARSE_DEEPSEEK_JS = r"""function parseDeepSeek(resp, C) {
  const r = resp || {};
  const choice = (r.choices && r.choices[0]) || {};
  const content = String((choice.message && choice.message.content) || '');
  const u = r.usage || {};
  const hit = Number(u.prompt_cache_hit_tokens != null
    ? u.prompt_cache_hit_tokens
    : ((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0)) || 0;
  let miss = u.prompt_cache_miss_tokens != null ? Number(u.prompt_cache_miss_tokens) : null;
  const promptTokens = Number(u.prompt_tokens != null ? u.prompt_tokens : ((miss || 0) + hit)) || 0;
  if (miss == null || !Number.isFinite(miss)) miss = Math.max(promptTokens - hit, 0);
  const completion = Number(u.completion_tokens) || 0;
  const P = C.prices_usd_per_1m;
  const cost = (miss * P.miss + hit * P.hit + completion * P.out) / 1e6;
  return {
    content,
    finish_reason: choice.finish_reason || null,
    usage: {
      model: r.model || C.llm_model,
      prompt_tokens: promptTokens,
      completion_tokens: completion,
      prompt_cache_hit_tokens: hit,
      cost_usd: Number(cost.toFixed(6)),
    },
  };
}
function parseJsonLoose(text) {
  let s = String(text || '').trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(s);
  if (fence) s = fence[1];
  try {
    return JSON.parse(s);
  } catch (_e) {
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a >= 0 && b > a) {
      try {
        return JSON.parse(s.slice(a, b + 1));
      } catch (_e2) {
        return null;
      }
    }
    return null;
  }
}"""

# Same price / model / thinking constants as build_psy_04_05.py (peak prices, USD per 1M tokens).
LLM_CONSTANTS_JS = r"""  llm_model: 'deepseek-flash',
  thinking: { type: 'disabled' },
  prices_usd_per_1m: { tier: 'peak', miss: 0.3, hit: 0.006, out: 1.2 },
  chars_per_token: 2,
  monthly_budget_usd: 5,
  stop_ratio: 0.8,"""

LLM_USAGE_INSERT_SQL = """INSERT INTO psy.llm_usage (
  exam_set_id, workflow_name, model, prompt_tokens, completion_tokens, cost_usd,
  prompt_version, workflow_version, prompt_cache_hit_tokens, step
)
SELECT
  NULLIF($1::text, '')::uuid, $2, $3, $4::int, $5::int, $6::numeric,
  $7, $8, $9::int, $10
WHERE $11::boolean
RETURNING id"""

SPENT_MONTH_SQL = """SELECT COALESCE(SUM(u.cost_usd), 0)::float8 AS spent_month_usd
FROM psy.llm_usage u
WHERE u.created_at >= (date_trunc('month', now() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow')"""


def js_check_placeholders(js: str, where: str) -> str:
    """Fail the build if a __PLACEHOLDER__ was left unreplaced in a Code node script."""
    left = re.findall(r"__[A-Z][A-Z0-9_]+__", js)
    if left:
        raise RuntimeError(f"{where}: unreplaced placeholders {sorted(set(left))}")
    return js
