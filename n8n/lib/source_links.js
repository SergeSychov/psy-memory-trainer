'use strict';

/**
 * Lecture source links: classification, canonicalisation, limits (step 2).
 * Pure functions — string in, value out. No network, no DB, no n8n.
 *
 * The sha256 of `canonical` is computed by the DB (sha256(convert_to(...))),
 * this module only normalises. URLs are never echoed in error values:
 * results carry machine codes (`error`) only.
 */

const KiB = 1024;
const MiB = 1024 * KiB;
const GiB = 1024 * MiB;

/** Every magic number of the lecture-intake feature lives here. */
const LIMITS = Object.freeze({
  // quota / throttling
  default_quota: 2,
  daily_cap: 10,
  max_failures_24h: 5,
  monthly_budget_usd: 5,
  stop_ratio: 0.8,
  request_timeout_hours: 8,
  // media
  max_duration_sec: 7200,
  duration_tolerance_sec: 60,
  // Chat files via Telegram: the Cloudflare Worker downloads the file and pushes it to the server
  // (upload v1, option C; n8n only sends the file_id). Bot API ceiling is 20 MiB.
  chat_files_enabled: true,
  chat_file_max_bytes: 20 * MiB,
  link_max_bytes: 4 * GiB,
  // documents (PDF / DOCX, step 2c): by link up to 40 MiB; chat files use chat_file_max_bytes when enabled
  doc_link_max_bytes: 40 * MiB,
  doc_max_pages: 300,
  // text lecture (unchanged). Exam lists use exam_list_min_chars, not this floor.
  text_min_chars: 2000,
  text_max_chars: 250000,
  // Exam question list (paste or extracted file). A valid 2-question list is
  // accepted even if shorter; unstructured text below this goes back with a hint.
  exam_list_min_chars: 200,
  // dialog
  session_ttl_min: 30,
  course_title_min: 2,
  course_title_max: 80,
  course_page_size: 4,
  // links
  url_max_length: 2048,
  max_urls_considered: 10,
  // channel-agnostic message limits
  button_id_max_bytes: 48,
  button_label_max: 40,
  max_button_rows: 6,
  max_buttons_per_row: 2,
  telegram_text_limit: 4096,
  event_id_max: 128,
  external_id_max: 128,
  file_ref_max: 512,
  file_name_max: 255,
  mime_max: 127,
  display_name_max: 64,
  command_max: 32,
});

const ERR = Object.freeze({
  UNSUPPORTED_LINK: 'unsupported_link',
  UNSUPPORTED_FORMAT: 'unsupported_format',
  TOO_LARGE: 'too_large',
  TOO_LONG: 'too_long',
  TEXT_TOO_SHORT: 'text_too_short',
  // step 2c: documents (never merged into unsupported_link)
  TOO_LONG_TEXT: 'too_long_text',
  FOLDER: 'folder',
  GOOGLE_DOC: 'google_doc',
});

/** `resolved_kind` values of /source/probe that are read as text (no ASR). */
const DOC_RESOLVED_KINDS = Object.freeze(['pdf', 'docx', 'text']);

const TRACKING_PARAMS = new Set([
  'fbclid',
  'gclid',
  'dclid',
  'yclid',
  'ysclid',
  'msclkid',
  'igshid',
  'mc_cid',
  'mc_eid',
  '_openstat',
  'utm',
  'ref_src',
]);

const YANDEX_HOSTS = new Set(['disk.yandex.ru', 'disk.yandex.com', 'yadi.sk']);
const GDRIVE_HOST = 'drive.google.com';
const GOOGLE_DOCS_HOST_RE = /(^|\.)(docs|sheets|slides|forms)\.google\.com$/;
const YANDEX_KEY_RE = /^[A-Za-z0-9_-]{6,128}$/;
// Hyphen first so `_`/`-` stay literals in every JS engine/sandbox character class.
const GDRIVE_ID_RE = /^[-A-Za-z0-9_]{10,200}$/;
const IPV4_RE = /^\d{1,3}(\.\d{1,3}){3}$/;
/** Invisible / awkward chars Telegram or copy-paste sometimes inject into a pasted link. */
const LINK_INVISIBLE_RE = /[\u200B-\u200D\uFEFF\u00A0\u2028\u2029]/g;
const INTERNAL_SUFFIXES = [
  '.local',
  '.localhost',
  '.internal',
  '.localdomain',
  '.lan',
  '.home',
  '.corp',
  '.intranet',
  '.home.arpa',
];

function fail(error) {
  return { kind: null, canonical: null, error };
}

function isTrackingParam(name) {
  const n = String(name).toLowerCase();
  return n.startsWith('utm_') || TRACKING_PARAMS.has(n);
}

/**
 * Strip zero-width / NBSP / line-separator junk (no trim — lecture bodies may end with spaces).
 * @param {string} s
 * @returns {string}
 */
function stripInvisibleChars(s) {
  if (typeof s !== 'string') return '';
  return s.replace(LINK_INVISIBLE_RE, (ch) => (ch === '\u00A0' || ch === '\u2028' || ch === '\u2029' ? ' ' : ''));
}

/**
 * Trim and strip invisible junk from pasted links.
 * @param {string} s
 * @returns {string}
 */
function normalizeLinkText(s) {
  return stripInvisibleChars(s).trim();
}

/**
 * Drive file id: A–Z a–z 0–9 _ - , length 10..200.
 * Char-code loop (not only a regex) so sandboxed engines cannot mis-parse the class.
 * @param {string} id
 * @returns {boolean}
 */
function isGdriveId(id) {
  if (typeof id !== 'string') return false;
  const n = id.length;
  if (n < 10 || n > 200) return false;
  for (let i = 0; i < n; i += 1) {
    const c = id.charCodeAt(i);
    const ok =
      (c >= 48 && c <= 57) ||
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      c === 45 ||
      c === 95;
    if (!ok) return false;
  }
  return GDRIVE_ID_RE.test(id);
}

/**
 * Pull http(s)-looking links (and a few well-known bare hosts) out of free text.
 * Trailing punctuation is trimmed. Order of appearance is preserved.
 * @param {string} text
 * @returns {string[]}
 */
function extractUrls(text) {
  const src = normalizeLinkText(typeof text === 'string' ? text : '');
  const out = [];
  const re =
    /(?:[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/|(?:disk\.yandex\.(?:ru|com)|yadi\.sk|drive\.google\.com|docs\.google\.com)\/)[^\s<>"'«»]+/g;
  let m = re.exec(src);
  while (m && out.length < LIMITS.max_urls_considered) {
    let url = normalizeLinkText(m[0].replace(/[.,;:!?)\]}]+$/, ''));
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) url = `https://${url}`;
    if (url) out.push(url);
    m = re.exec(src);
  }
  return out;
}

/**
 * Merge adapter-provided link URLs (e.g. Telegram entities) with links found in text.
 * Dedup by classifySource().canonical so entity url + same link in text count as one
 * (query/ZWSP/`link_preview_options` variants collapse).
 * @param {string} text
 * @param {string[]|null|undefined} linkUrls
 * @returns {string[]}
 */
function collectSourceUrls(text, linkUrls) {
  const out = [];
  const seen = new Set();
  const add = (raw) => {
    const n = normalizeLinkText(raw);
    if (!n || n.length > LIMITS.url_max_length) return;
    // classifySource is a function declaration below — hoisted in this module scope.
    const cls = classifySource(n);
    const key = (cls && cls.canonical) || `raw:${n.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(n);
  };
  if (Array.isArray(linkUrls)) {
    for (const u of linkUrls) {
      if (out.length >= LIMITS.max_urls_considered) break;
      add(u);
    }
  }
  for (const u of extractUrls(text)) {
    if (out.length >= LIMITS.max_urls_considered) break;
    add(u);
  }
  return out;
}

/**
 * Google Docs / Sheets / Slides without URL.pathname (sandbox-safe).
 * `docs.google.com/document/d/<id>/…` → gdrive_public (whisper exports txt/docx).
 * Sheets / Slides / Forms → unsupported_format.
 * @param {string} raw already normalizeLinkText'd https URL
 * @returns {{kind: string, canonical: string}|{error: string, kind: null, canonical: null}|null}
 */
function classifyGdocsFast(raw) {
  const lower = raw.toLowerCase();
  if (/^https:\/\/(?:sheets|slides|forms)\.google\.com\//i.test(raw)) {
    return fail(ERR.UNSUPPORTED_FORMAT);
  }
  if (!lower.startsWith('https://docs.google.com/')) return null;
  if (/^https:\/\/docs\.google\.com\/(?:spreadsheets|presentation|forms)\b/i.test(raw)) {
    return fail(ERR.UNSUPPORTED_FORMAT);
  }
  const doc = raw.match(
    /^https:\/\/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([^/?#]+)(?:\/|\?|#|$)/i,
  );
  if (!doc) return fail(ERR.UNSUPPORTED_LINK);
  const id = doc[1];
  if (!isGdriveId(id)) return fail(ERR.UNSUPPORTED_LINK);
  return { kind: 'gdrive_public', canonical: `https://docs.google.com/document/d/${id}/edit` };
}

/**
 * Drive file link without relying on URL.pathname (sandbox-safe fast path).
 * @param {string} raw already normalizeLinkText'd https URL
 * @returns {{kind: string, canonical: string}|{error: string, kind: null, canonical: null}|null}
 */
function classifyGdriveFast(raw) {
  const lower = raw.toLowerCase();
  if (!lower.startsWith('https://drive.google.com/')) return null;
  if (/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\//i.test(raw)) {
    return fail(ERR.FOLDER);
  }
  let id = null;
  const file = raw.match(/^https:\/\/drive\.google\.com\/file\/(?:u\/\d+\/)?d\/([^/?#]+)(?:\/|\?|#|$)/i);
  if (file) id = file[1];
  if (!id) {
    const open = raw.match(/^https:\/\/drive\.google\.com\/(?:u\/\d+\/)?(?:open|uc)(?:\?|#|$)/i);
    if (open) {
      const q = raw.indexOf('?');
      if (q >= 0) {
        const params = raw.slice(q + 1).split(/[#&]/);
        for (const part of params) {
          const eq = part.indexOf('=');
          const k = eq >= 0 ? part.slice(0, eq) : part;
          const v = eq >= 0 ? part.slice(eq + 1) : '';
          if (k === 'id') {
            try {
              id = decodeURIComponent(v);
            } catch (_e) {
              id = v;
            }
            break;
          }
        }
      }
    }
  }
  if (id == null) return fail(ERR.UNSUPPORTED_LINK);
  if (!isGdriveId(id)) return fail(ERR.UNSUPPORTED_LINK);
  return { kind: 'gdrive_public', canonical: `https://drive.google.com/file/d/${id}/view` };
}

function hasNonAscii(str) {
  // eslint-disable-next-line no-control-regex
  return /[^\x00-\x7f]/.test(str);
}

function hasControlOrSpace(str) {
  // eslint-disable-next-line no-control-regex
  return /[\x00-\x20\x7f]/.test(str);
}

function isIpLiteralHost(hostname) {
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  if (IPV4_RE.test(hostname)) return true;
  // WHATWG normalises 0x7f.1 / 2130706433 to dotted quads, but be defensive:
  if (/^(0x[0-9a-f]+|\d+)$/i.test(hostname)) return true;
  const last = hostname.split('.').pop();
  if (/^(0x[0-9a-f]+|\d+)$/i.test(last)) return true; // numeric TLD is never a real host
  return false;
}

function isInternalHost(hostname) {
  if (hostname === 'localhost') return true;
  if (!hostname.includes('.')) return true; // single-label (intranet) host
  return INTERNAL_SUFFIXES.some((s) => hostname.endsWith(s));
}

/**
 * Regex parser used when the runtime has no URL class (the n8n Code sandbox).
 * Returns the same shape the code reads from URL: protocol, username, password, port,
 * hostname, pathname, searchParams entries. Conservative: anything odd is refused.
 * @param {string} s normalized https URL
 */
function parseHttpsNoUrl(s) {
  const m = s.match(/^([A-Za-z][A-Za-z0-9+.-]*):\/\/([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/);
  if (!m) return null;
  const protocol = m[1].toLowerCase() + ':';
  let auth = m[2];
  let username = '';
  let password = '';
  const at = auth.lastIndexOf('@');
  if (at >= 0) {
    const ui = auth.slice(0, at);
    auth = auth.slice(at + 1);
    const c = ui.indexOf(':');
    username = c >= 0 ? ui.slice(0, c) : ui;
    password = c >= 0 ? ui.slice(c + 1) : '';
    if (!username && !password) username = '@'; // bare "@" still means credentials were present
  }
  let host = auth;
  let port = '';
  if (host.startsWith('[')) {
    const end = host.indexOf(']');
    if (end < 0) return null;
    const rest = host.slice(end + 1);
    host = host.slice(0, end + 1);
    if (rest) {
      if (!/^:\d*$/.test(rest)) return null;
      port = rest.slice(1);
    }
  } else {
    const c = host.lastIndexOf(':');
    if (c >= 0) {
      port = host.slice(c + 1);
      host = host.slice(0, c);
      if (!/^\d*$/.test(port)) return null;
    }
  }
  if (!host) return null;
  if (/[\\%/@?#\s]/.test(host)) return null; // encoded or backslash hosts: refuse rather than guess
  if (port !== '' && Number(port) > 65535) return null;
  if (port !== '' && Number(port) === 443) port = '';
  const hostname = host.toLowerCase();
  let path = m[3] || '';
  if (/[\\]/.test(path)) return null;
  if (!path.startsWith('/')) path = '/' + path;
  const segs = path.split('/');
  const out = [];
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    const last = i === segs.length - 1;
    if (seg === '.' || seg === '%2e' || seg === '%2E') {
      if (last) out.push('');
    } else if (seg === '..' || /^\.(%2e|%2E)$|^(%2e|%2E)\.$|^(%2e|%2E)(%2e|%2E)$/i.test(seg)) {
      out.pop();
      if (last) out.push('');
    } else {
      out.push(seg);
    }
  }
  let pathname = out.join('/');
  if (!pathname.startsWith('/')) pathname = '/' + pathname;
  pathname = pathname.replace(/[^\x00-\x7f]/g, (ch) => encodeURIComponent(ch));
  const query = m[4] ? m[4].slice(1) : '';
  const entries = [];
  for (const part of query.split('&')) {
    if (!part) continue;
    const eq = part.indexOf('=');
    const k = eq >= 0 ? part.slice(0, eq) : part;
    const v = eq >= 0 ? part.slice(eq + 1) : '';
    const dec = (x) => {
      const plus = x.replace(/\+/g, ' ');
      try {
        return decodeURIComponent(plus);
      } catch (_e) {
        return plus;
      }
    };
    entries.push([dec(k), dec(v)]);
  }
  return {
    protocol,
    username,
    password,
    port,
    hostname,
    pathname,
    searchParams: { entries: () => entries[Symbol.iterator]() },
  };
}

function parseHttps(raw) {
  if (typeof raw !== 'string') return null;
  const s = normalizeLinkText(raw);
  if (!s || s.length > LIMITS.url_max_length || hasControlOrSpace(s)) return null;
  let u;
  try {
    u = typeof URL === 'function' ? new URL(s) : parseHttpsNoUrl(s);
  } catch (_e) {
    return null;
  }
  if (!u) return null;
  if (u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  if (u.port && u.port !== '443') return null;
  return u;
}

function formEncode(v) {
  return encodeURIComponent(v)
    .replace(/%20/g, '+')
    .replace(/[!'()~]/g, (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase());
}

function canonicalQuery(u) {
  const kept = [];
  for (const [k, v] of u.searchParams.entries()) {
    if (!isTrackingParam(k)) kept.push([k, v]);
  }
  if (!kept.length) return '';
  if (typeof URLSearchParams === 'function') {
    const p = new URLSearchParams();
    for (const [k, v] of kept) p.append(k, v);
    return '?' + p.toString();
  }
  return '?' + kept.map(([k, v]) => formEncode(k) + '=' + formEncode(v)).join('&');
}

function classifyYandex(u) {
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts.length !== 2 || !['i', 'd'].includes(parts[0])) return fail(ERR.UNSUPPORTED_LINK);
  if (!YANDEX_KEY_RE.test(parts[1])) return fail(ERR.UNSUPPORTED_LINK);
  const host = u.hostname === 'yadi.sk' ? 'yadi.sk' : u.hostname;
  return {
    kind: 'yandex_public',
    canonical: `https://${host}/${parts[0]}/${parts[1]}`,
    // /d/<key> may be a folder: the service probe decides, v1 refuses folders.
    maybe_folder: parts[0] === 'd',
  };
}

function classifyGdrive(u) {
  const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 'drive' && parts.includes('folders')) return fail(ERR.FOLDER);
  let id = null;
  if (parts[0] === 'file' && parts[1] === 'd' && parts.length >= 3) {
    id = parts[2];
  } else if (
    (parts.length === 1 && (parts[0] === 'open' || parts[0] === 'uc')) ||
    (parts.length === 3 && parts[0] === 'u' && /^\d{1,2}$/.test(parts[1]) && (parts[2] === 'open' || parts[2] === 'uc'))
  ) {
    id = u.searchParams.get('id');
  }
  if (!id || !isGdriveId(id)) return fail(ERR.UNSUPPORTED_LINK);
  return {
    kind: 'gdrive_public',
    canonical: `https://drive.google.com/file/d/${id}/view`,
  };
}

function classifyDirect(u) {
  const host = u.hostname.replace(/\.$/, '');
  if (!host || hasNonAscii(host) || host.includes('xn--')) return fail(ERR.UNSUPPORTED_LINK);
  if (isIpLiteralHost(host) || isInternalHost(host)) return fail(ERR.UNSUPPORTED_LINK);
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host)) {
    return fail(ERR.UNSUPPORTED_LINK);
  }
  return {
    kind: 'direct_url',
    canonical: `https://${host}${u.pathname}${canonicalQuery(u)}`,
  };
}

/**
 * Classify a single URL string.
 * @param {string} url
 * @returns {{kind: ('yandex_public'|'gdrive_public'|'direct_url'|null), canonical: (string|null), error?: string, maybe_folder?: boolean}}
 */
function classifySource(url) {
  const raw = normalizeLinkText(typeof url === 'string' ? url : '');
  // Fast paths without URL.pathname (avoids sandbox URL quirks).
  const gdocs = classifyGdocsFast(raw);
  if (gdocs) return gdocs;
  const gfast = classifyGdriveFast(raw);
  if (gfast) return gfast;
  // Reject non-https schemes (javascript:, file:, http:, ftp:, data:) and unicode hosts up front.
  const u = parseHttps(raw);
  if (!u) return fail(ERR.UNSUPPORTED_LINK);
  const host = u.hostname.replace(/\.$/, '');
  if (YANDEX_HOSTS.has(host)) return classifyYandex(u);
  if (host === GDRIVE_HOST) return classifyGdrive(u);
  // Leftover docs/sheets hosts after fast path (odd paths).
  if (GOOGLE_DOCS_HOST_RE.test(host)) return fail(ERR.UNSUPPORTED_FORMAT);
  return classifyDirect(u);
}

function finiteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Check size / duration against product limits. Unknown values pass here
 * (they are re-checked after probe / ffprobe).
 * Text over `text_max_chars` is `too_long_text` (length of the text), never `too_large`
 * (that one is the file size). `resolved_kind` pdf|docx|text selects the 40 MiB
 * document ceiling for links; `pages` over `doc_max_pages` is also `too_long_text`.
 * @param {{size_bytes?: number, duration_sec?: number, kind?: string, text_chars?: number, resolved_kind?: string, pages?: number}} p
 * @returns {{ok: boolean, error?: string}}
 */
function checkLimits(p = {}) {
  const kind = p.kind;
  if (kind === 'text') {
    const chars = finiteNumber(p.text_chars != null ? p.text_chars : p.size_bytes);
    if (chars == null || chars < LIMITS.text_min_chars) return { ok: false, error: ERR.TEXT_TOO_SHORT };
    if (chars > LIMITS.text_max_chars) return { ok: false, error: ERR.TOO_LONG_TEXT };
    return { ok: true };
  }
  const size = finiteNumber(p.size_bytes);
  const isDoc = DOC_RESOLVED_KINDS.includes(p.resolved_kind);
  let maxBytes = LIMITS.link_max_bytes;
  if (kind === 'chat_file') maxBytes = LIMITS.chat_file_max_bytes;
  else if (isDoc) maxBytes = LIMITS.doc_link_max_bytes;
  if (size != null && size > maxBytes) return { ok: false, error: ERR.TOO_LARGE };
  const pages = finiteNumber(p.pages);
  if (pages != null && pages > LIMITS.doc_max_pages) return { ok: false, error: ERR.TOO_LONG_TEXT };
  const dur = finiteNumber(p.duration_sec);
  if (dur != null && dur > LIMITS.max_duration_sec + LIMITS.duration_tolerance_sec) {
    return { ok: false, error: ERR.TOO_LONG };
  }
  return { ok: true };
}

module.exports = {
  LIMITS,
  ERR,
  DOC_RESOLVED_KINDS,
  stripInvisibleChars,
  normalizeLinkText,
  isGdriveId,
  extractUrls,
  collectSourceUrls,
  classifySource,
  checkLimits,
  isTrackingParam,
};
