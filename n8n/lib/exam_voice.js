'use strict';

/**
 * Voice for «Подробнее» (step 3d): pure helpers shared by psy_08 (button) and psy_14 (send).
 * No I/O. Inlined into n8n Code nodes by n8n/scripts/build_psy_14_exam_voice.py and
 * n8n/scripts/patch_psy_08_voice.py.
 */

const VOICE_ID = 'piper:ru_RU-denis-medium';
const VOICE_MODEL_VERSION = 'piper-1.9.0/denis-medium/norm-v1';
const VOICE_CB_PREFIX = 'exam:voice:';
const VOICE_LABEL = '🎧 Послушать';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VOICE_CB_RE = /^exam:voice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

function isTrue(v) {
  return v === true || v === 't' || v === 'true' || v === 1 || v === '1';
}

/** Callback id for the button (≤ 64 bytes) or null for a bad item id. */
function voiceCallbackId(itemId) {
  const id = String(itemId || '').toLowerCase();
  return UUID_RE.test(id) ? VOICE_CB_PREFIX + id : null;
}

/** Parse callback_data → item uuid or null. */
function parseVoiceCallback(data) {
  const m = VOICE_CB_RE.exec(String(data || ''));
  return m ? m[1] : null;
}

/** Was the «Подробнее» text actually sent now (ready text in the DB row)? */
function detailWasSent(detailRow) {
  if (!detailRow) return false;
  const status = String(detailRow.detail_status || '');
  return status === 'ready' && String(detailRow.detail_text || '').trim() !== '';
}

/**
 * Put the «🎧 Послушать» button on the LAST detail chunk in the outgoing list.
 * Only when the user has voice enabled and the detail text was sent. Returns a new list.
 * `detailCount` = how many trailing items are detail chunks (added by applyDetailResult).
 */
function addVoiceButton(list, detailRow, itemId, detailCount) {
  const arr = Array.isArray(list) ? list.slice() : [];
  if (!detailRow || !isTrue(detailRow.voice_enabled) || !detailWasSent(detailRow)) return arr;
  const cb = voiceCallbackId(itemId);
  if (!cb || !detailCount || detailCount < 1 || arr.length < 1) return arr;
  const idx = arr.length - 1;
  const last = arr[idx] || {};
  const hasButtons = Array.isArray(last.buttons) && last.buttons.length > 0;
  if (hasButtons) return arr; // never overwrite other buttons
  arr[idx] = { ...last, buttons: [[{ label: VOICE_LABEL, id: cb }]] };
  return arr;
}

const REFUSE_TEXT = {
  not_enabled: 'Озвучка пока выключена.',
  not_found: 'Не нашёл этот вопрос. Откройте его заново из экзамена.',
  not_owner: 'Не нашёл этот вопрос. Откройте его заново из экзамена.',
  no_detail: 'Сначала откройте «Подробнее» — озвучиваю именно его.',
  pending: 'Уже собираю это голосовое, минутку 🙂',
  limit: 'Лимит новых озвучек на этот месяц закончился (100). Уже готовые записи доступны как раньше.',
  failed_permanent: 'Этот текст пока не получается озвучить. Попробуйте завтра.',
};

/** Decide what psy_14 does after psy.claim_exam_voice. */
function decideVoice(plan, claim) {
  const p = plan || {};
  const c = claim || {};
  const base = {
    chat_id: String(p.chat_id || ''),
    user_id: String(p.user_id || ''),
    item_id: String(p.item_id || ''),
    voice: p.voice || VOICE_ID,
    model_version: p.model_version || VOICE_MODEL_VERSION,
    text_hash: c.text_hash || '',
    ordinal: c.ordinal == null ? null : Number(c.ordinal),
  };
  const n = base.ordinal ? ` — вопрос ${base.ordinal}` : '';
  base.title = `Подробнее${n}`;
  base.caption = `🎧 Подробнее${n}`;
  base.file_name = `podrobnee${base.ordinal ? '_' + base.ordinal : ''}.mp3`;
  if (!base.chat_id) return { ...base, route: 'drop', message: '' };
  if (c.action === 'cached' && c.tg_file_id) {
    return { ...base, route: 'cached', file_id: String(c.tg_file_id), message: '' };
  }
  if (c.action === 'generate' && String(c.detail_text || '').trim()) {
    const chars = String(c.detail_text).length;
    const wait = chars > 2500 ? 'около минуты' : 'полминуты';
    return {
      ...base,
      route: 'generate',
      detail_text: String(c.detail_text),
      message: `Собираю голосовое… это займёт ${wait}.`,
    };
  }
  const reason = String(c.reason || 'not_found');
  return { ...base, route: 'refuse', reason, message: REFUSE_TEXT[reason] || REFUSE_TEXT.not_found };
}

/** Extract the audio file_id/duration from a Telegram sendAudio response (n8n node output). */
function voiceResult(tg) {
  const j = tg || {};
  const msg = j.result && typeof j.result === 'object' ? j.result : j;
  const audio = msg && (msg.audio || msg.voice || msg.document);
  if (!audio || !audio.file_id) {
    return { ok: false, error: String(j.error || j.description || 'no file_id in telegram response').slice(0, 300) };
  }
  return {
    ok: true,
    file_id: String(audio.file_id),
    duration_s: audio.duration == null ? null : Number(audio.duration),
    bytes: audio.file_size == null ? null : Number(audio.file_size),
  };
}

const api = {
  VOICE_ID,
  VOICE_MODEL_VERSION,
  VOICE_CB_PREFIX,
  VOICE_LABEL,
  VOICE_CB_RE,
  REFUSE_TEXT,
  isTrue,
  voiceCallbackId,
  parseVoiceCallback,
  detailWasSent,
  addVoiceButton,
  decideVoice,
  voiceResult,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
