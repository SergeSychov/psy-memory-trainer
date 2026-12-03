'use strict';

/**
 * Contract for the Cloudflare Worker "push-file" path (upload v1, option C).
 *
 * n8n will POST JSON to the Worker; the Worker downloads the Telegram file
 * itself and POSTs the bytes to the inbox upload ingress. This module only
 * builds and checks that JSON — no network, no secrets, no hostnames.
 *
 * The shared secret, the Worker path secret, the bot token and the upload
 * token stay in n8n / Worker env. They are never arguments here.
 */

const KiB = 1024;
const MiB = 1024 * KiB;

/** Telegram chat-file ceiling once option C is on. Matches the Worker cap. */
const PUSH_MAX_BYTES = 20 * MiB;

/** Same rule as whisper INBOX_NAME: inbox/<name>, no ".part". */
const INBOX_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Telegram file_id is an opaque token; letters, digits, _ and - only. */
const FILE_ID_RE = /^[A-Za-z0-9_-]{5,256}$/;

const PUSH_PATH = 'internal/push-file';

/**
 * @param {unknown} name
 * @returns {string|null}
 */
function sanitizeInboxName(name) {
  if (name == null || name === '') return null;
  if (typeof name !== 'string') return null;
  if (name.endsWith('.part')) return null;
  if (!INBOX_NAME_RE.test(name)) return null;
  return name;
}

/**
 * Build the JSON body for POST .../internal/push-file.
 * Rejects any URL-like field so a caller cannot smuggle a fetch target.
 *
 * @param {{file_id?: unknown, inbox_name?: unknown} & Record<string, unknown>} input
 * @returns {{ok: true, body: {file_id: string, inbox_name?: string}} | {ok: false, error: string}}
 */
function buildPushBody(input) {
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  if (!src) return { ok: false, error: 'bad_request' };

  const forbidden = ['url', 'uri', 'href', 'host', 'hostname', 'endpoint', 'upload_url', 'file_path', 'file_url', 'target'];
  for (const key of Object.keys(src)) {
    if (forbidden.includes(key)) return { ok: false, error: 'bad_request' };
  }

  const fileId = typeof src.file_id === 'string' ? src.file_id : '';
  if (!FILE_ID_RE.test(fileId)) return { ok: false, error: 'bad_file_id' };

  const body = { file_id: fileId };
  if (src.inbox_name != null && src.inbox_name !== '') {
    const name = sanitizeInboxName(src.inbox_name);
    if (!name) return { ok: false, error: 'bad_inbox_name' };
    body.inbox_name = name;
  }
  return { ok: true, body };
}

/**
 * @param {number} status
 * @param {unknown} json
 * @returns {{ok: true, path?: string, size_bytes: number} | {ok: false, error: string, status: number}}
 */
function parsePushResponse(status, json) {
  const code = Number(status);
  if (!Number.isFinite(code)) return { ok: false, error: 'upload_failed', status: 0 };
  const payload = json && typeof json === 'object' ? json : {};
  if (code >= 200 && code < 300 && payload.ok === true) {
    const size = Number(payload.size_bytes);
    if (!Number.isFinite(size) || size < 1) return { ok: false, error: 'upload_failed', status: code };
    const out = { ok: true, size_bytes: size };
    if (typeof payload.path === 'string' && payload.path.startsWith('inbox/')) out.path = payload.path;
    return out;
  }
  const error = typeof payload.error === 'string' && payload.error ? payload.error : 'upload_failed';
  return { ok: false, error, status: code };
}

module.exports = {
  PUSH_MAX_BYTES,
  PUSH_PATH,
  INBOX_NAME_RE,
  FILE_ID_RE,
  sanitizeInboxName,
  buildPushBody,
  parsePushResponse,
};
