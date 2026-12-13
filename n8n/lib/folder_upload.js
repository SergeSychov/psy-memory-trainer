'use strict';

/**
 * Folder link for «Добавить лекцию» (flag users.folder_upload).
 * Pure: listing JSON in, plan out. No network, no DB, no n8n.
 *
 * Listing itself is done elsewhere, with what the product already has:
 *   Yandex public folder — cloud-api public resources, no API key;
 *   Google Drive folder — n8n credential «Google Drive account» (same as psy_01).
 *
 * Mapping: a direct subfolder named `YYYY-MM-DD …` is one lecture (that date).
 * Loose files in the folder root are one more lecture («Файлы в корне»).
 * The lecture model has no separate shelf for course extras (that exists only
 * on exam sources). Loose root files are one lecture («Файлы в корне»).
 * A dated subfolder with audio or video keeps today's pipeline; its documents
 * stay extra materials (not downloaded into the transcript).
 * A subfolder with no audio is a «документы» lecture: after «Загрузить» the
 * texts are extracted and the lecture is queued like a single text lecture
 * (konspekt, no extract_audio). Chapter split is not implemented; text over
 * the existing character limit is truncated with a note.
 *
 * Origin matches the bulk loader: { folder_url, folder_path } under ref.origin.
 */

const { LIMITS, isGdriveId, normalizeLinkText, checkLimits } = require('./source_links');

const FILE_CAP = 60;
const ROOT_TITLE = 'Файлы в корне';
const AUDIO_EXT = ['mp3', 'm4a', 'wav', 'ogg', 'oga', 'opus', 'aac', 'flac', 'wma'];
const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'mkv', 'webm', 'avi', 'mpeg', 'mpg', '3gp'];
const FOLDER_TEXT_EXT = ['txt', 'md', 'markdown'];
const PDF_MIME = 'application/pdf';
const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const PPTX_MIME = 'application/vnd.openxmlformats-officedocument.presentationml.presentation';
/** Same ceiling as psy_04 max_cost_usd_per_lecture. The card shows an upper estimate, not a charge. */
const LECTURE_COST_CEILING_USD = 0.3;
const GDOC_MIME = 'application/vnd.google-apps.document';
const FOLDER_MIME = 'application/vnd.google-apps.folder';

const FOLDER_CLOSED =
  'Не получилось открыть папку: доступ по ссылке, похоже, закрыт. Откройте доступ всем, у кого есть ссылка, и пришлите её ещё раз. ' +
  'Яндекс Диск: «Поделиться» и скопировать ссылку, не только по приглашению. ' +
  'Google Диск: «Настроить доступ» → «Все, у кого есть ссылка».';

function folderPlural(n, one, few, many) {
  const a = Math.abs(Number(n) || 0) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

function extOf(name) {
  const s = String(name || '').toLowerCase();
  const i = s.lastIndexOf('.');
  return i >= 0 ? s.slice(i + 1) : '';
}

function finite(n) {
  const v = Number(n);
  return Number.isFinite(v) && v >= 0 ? v : null;
}

function isValidDate(ymd) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(ymd || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/** Subfolder name `YYYY-MM-DD` or `YYYY-MM-DD <rest>`. Names starting with `_` are skipped. */
function folderNameDate(name) {
  const s = String(name || '').trim();
  if (!s || s.startsWith('_')) return null;
  const m = /^(\d{4}-\d{2}-\d{2})(?:\s+\S.*)?$/.exec(s);
  if (!m || !isValidDate(m[1])) return null;
  return m[1];
}

function sanitizeName(str, max) {
  let s = String(str == null ? '' : str)
    .replace(/[a-zA-Z][a-zA-Z0-9+.-]*:\/\/\S+/g, '')
    .replace(/[<>]/g, ' ');
  // eslint-disable-next-line no-control-regex
  s = s.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (max && s.length > max) s = s.slice(0, max).trim();
  return s;
}

function fileKind(meta) {
  const mime = String((meta && (meta.mime || meta.mime_type || meta.mimeType)) || '').split(';', 1)[0].trim().toLowerCase();
  const name = meta && meta.name;
  const ext = extOf(name);
  const media = String((meta && (meta.media_type || meta.mediaType)) || '').toLowerCase();
  if (mime === FOLDER_MIME || (meta && meta.type === 'dir')) return 'dir';
  if (mime.startsWith('audio/') || media === 'audio' || AUDIO_EXT.includes(ext)) return 'audio';
  if (mime.startsWith('video/') || media === 'video' || VIDEO_EXT.includes(ext)) return 'video';
  if (mime === PDF_MIME || ext === 'pdf') return 'pdf';
  if (mime === DOCX_MIME || ext === 'docx') return 'docx';
  if (mime === PPTX_MIME || ext === 'pptx') return 'pptx';
  if (mime === GDOC_MIME) return 'gdoc';
  if (mime.startsWith('text/') || FOLDER_TEXT_EXT.includes(ext)) return 'text';
  return 'other';
}

function fileKey(folderUrl, folderPath, name) {
  return `${folderUrl}\n${folderPath}\n${name}`;
}

/**
 * Public Drive folder or Yandex `/d/` link. `/i/` is always a single file.
 * @returns {{provider:'gdrive'|'yandex', canonical:string, folder_id?:string}|null}
 */
function classifyFolderLink(url) {
  const raw = normalizeLinkText(typeof url === 'string' ? url : '');
  const drive = raw.match(/^https:\/\/drive\.google\.com\/drive\/(?:u\/\d+\/)?folders\/([^/?#]+)/i);
  if (drive) {
    let id = drive[1];
    try {
      id = decodeURIComponent(id);
    } catch (_e) {
      /* keep */
    }
    if (!isGdriveId(id)) return null;
    return { provider: 'gdrive', canonical: `https://drive.google.com/drive/folders/${id}`, folder_id: id };
  }
  const y = raw.match(/^https:\/\/(?:disk\.yandex\.(?:ru|com)|yadi\.sk)\/d\/([A-Za-z0-9_-]{6,128})(?:\/|[?#]|$)/i);
  if (!y) return null;
  const host = raw.match(/^https:\/\/([^/]+)/i)[1].toLowerCase();
  const canonHost = host === 'yadi.sk' ? 'yadi.sk' : host;
  return { provider: 'yandex', canonical: `https://${canonHost}/d/${y[1]}` };
}

function pushFile(out, file) {
  out.seen += 1;
  if (out.seen > FILE_CAP) {
    out.overCap = true;
    return false;
  }
  out.files.push(file);
  return true;
}

function listedFile(base) {
  const kind = fileKind(base);
  const duration = finite(base.duration_sec);
  const durationMs = finite(base.duration_ms);
  return {
    name: sanitizeName(base.name, 200) || 'файл',
    kind,
    size_bytes: finite(base.size_bytes != null ? base.size_bytes : base.size),
    duration_sec: duration != null ? duration : durationMs != null ? Math.round(durationMs / 1000) : null,
    folder_name: sanitizeName(base.folder_name, 200),
    yandex_path: typeof base.yandex_path === 'string' ? base.yandex_path.slice(0, 1024) : null,
    drive_id: typeof base.drive_id === 'string' && isGdriveId(base.drive_id) ? base.drive_id : null,
  };
}

/**
 * Yandex public resource JSON (type=dir, one level of `_embedded` on child dirs).
 * Does not follow links inside HTML and does not download file bodies.
 */
function parseYandexListing(root) {
  const out = { files: [], seen: 0, overCap: false, error: null };
  if (!root || typeof root !== 'object') {
    out.error = 'download_failed';
    return out;
  }
  if (root.error || root.message === 'DiskNotFoundError') {
    out.error = 'not_public';
    return out;
  }
  if (root.type === 'file') {
    out.error = 'not_folder';
    return out;
  }
  if (root.type !== 'dir') {
    out.error = 'not_public';
    return out;
  }
  const items = (root._embedded && root._embedded.items) || [];
  const walk = (list, folderName) => {
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const name = item.name;
      if (item.type === 'dir') {
        if (folderName) continue; // one level only
        if (String(name || '').startsWith('_')) continue;
        const nested = (item._embedded && item._embedded.items) || [];
        if (!walk(nested, sanitizeName(name, 200))) return false;
        continue;
      }
      if (item.type !== 'file') continue;
      const file = listedFile({
        name,
        mime: item.mime_type,
        media_type: item.media_type,
        size: item.size,
        folder_name: folderName,
        yandex_path: typeof item.path === 'string' ? item.path : null,
      });
      if (!pushFile(out, file)) return false;
    }
    return true;
  };
  walk(items, '');
  if (root.truncated === true) out.overCap = true;
  return out;
}

/**
 * Drive files.list-shaped payload: `{ files: [{ id, name, mime_type|mimeType, size|size_bytes, folder_path, duration_ms }] }`.
 * `folder_path` is the chain of subfolder names (empty = root).
 */
function parseDriveListing(payload) {
  const out = { files: [], seen: 0, overCap: false, error: null };
  const files = payload && Array.isArray(payload.files) ? payload.files : null;
  if (!files) {
    out.error = payload && payload.error ? 'not_public' : 'download_failed';
    return out;
  }
  for (const item of files) {
    if (!item || typeof item !== 'object') continue;
    const mime = item.mime_type || item.mimeType;
    if (mime === FOLDER_MIME) continue;
    const path = Array.isArray(item.folder_path) ? item.folder_path.map((p) => String(p)) : [];
    if (path.some((p) => p.startsWith('_'))) continue;
    if (path.length > 1) continue; // one level, same as psy_01 depth 1
    const folderName = path.length === 1 ? sanitizeName(path[0], 200) : '';
    const durMs = item.duration_ms != null
      ? item.duration_ms
      : item.videoMediaMetadata && item.videoMediaMetadata.durationMillis;
    const file = listedFile({
      name: item.name,
      mime,
      size: item.size_bytes != null ? item.size_bytes : item.size,
      duration_ms: durMs,
      folder_name: folderName,
      drive_id: item.id,
    });
    if (!pushFile(out, file)) break;
  }
  if (payload.truncated === true) out.overCap = true;
  return out;
}

function sourceKindOf(provider) {
  return provider === 'yandex' ? 'yandex_public' : 'gdrive_public';
}

function primaryUrl(provider, folderUrl, file) {
  if (provider === 'yandex') return folderUrl;
  if (file.kind === 'gdoc' && file.drive_id) return `https://docs.google.com/document/d/${file.drive_id}/edit`;
  if (file.drive_id) return `https://drive.google.com/file/d/${file.drive_id}/view`;
  return folderUrl;
}

function resolvedOf(kind) {
  if (kind === 'audio' || kind === 'video') return kind;
  if (kind === 'pdf' || kind === 'docx') return kind;
  if (kind === 'text' || kind === 'gdoc') return 'text';
  return null;
}

function withinLimits(provider, file) {
  if (file.kind === 'pptx') {
    const size = file.size_bytes;
    return size == null || size <= LIMITS.doc_link_max_bytes;
  }
  const resolved = resolvedOf(file.kind);
  if (!resolved || file.kind === 'other' || file.kind === 'dir') return false;
  const lim = checkLimits({
    kind: sourceKindOf(provider),
    size_bytes: file.size_bytes == null ? undefined : file.size_bytes,
    duration_sec: resolved === 'audio' || resolved === 'video' ? file.duration_sec : undefined,
    resolved_kind: resolved === 'audio' || resolved === 'video' ? undefined : resolved,
  });
  return lim.ok;
}

function fileRole(file) {
  const name = String((file && file.name) || '').toLowerCase();
  if (name.includes('саммари') || name.includes('пересказ')) return 'summary';
  if (file.kind === 'text') return 'transcript';
  if (file.kind === 'pdf' || file.kind === 'docx' || file.kind === 'pptx' || file.kind === 'gdoc') return 'document';
  return 'other';
}

function byName(a, b) {
  return String(a.name).localeCompare(String(b.name), 'ru');
}

function publicFile(f) {
  return {
    name: f.name,
    kind: f.kind,
    role: f.role,
    size_bytes: f.size_bytes,
    duration_sec: f.duration_sec,
    url: f.url,
    yandex_path: f.yandex_path,
    source_kind: f.source_kind,
    drive_id: f.drive_id,
  };
}

function docFileKey(folderPath, name) {
  return `${folderPath}\n${name}`;
}

/**
 * Build the lecture text after extraction. Transcripts (расшифровка first) are the main text.
 * Without a transcript, documents are concatenated by name. Summaries («саммари»/«пересказ»)
 * stay supplementary. Over LIMITS.text_max_chars the text is cut and a note is appended.
 * @returns {{text: string, chars: number, truncated: boolean, too_short: boolean}|null}
 */
function composeLectureText(files, extracted) {
  const byKey = new Map();
  for (const row of Array.isArray(extracted) ? extracted : []) {
    if (row && row.key) byKey.set(row.key, row);
  }
  const ready = [];
  for (const file of Array.isArray(files) ? files : []) {
    const row = byKey.get(docFileKey(file.folder_path || '', file.name));
    if (!row || row.ok === false || !row.text) continue;
    ready.push({ name: file.name, role: file.role || fileRole(file), text: String(row.text) });
  }
  const transcripts = ready.filter((f) => f.role === 'transcript').sort((a, b) => {
    const ar = String(a.name).toLowerCase().includes('расшифровка') ? 0 : 1;
    const br = String(b.name).toLowerCase().includes('расшифровка') ? 0 : 1;
    return ar - br || byName(a, b);
  });
  const documents = ready.filter((f) => f.role === 'document').sort(byName);
  const summaries = ready.filter((f) => f.role === 'summary').sort(byName);
  const main = transcripts.length ? transcripts : documents;
  const extra = transcripts.length ? documents.concat(summaries) : summaries;
  if (!main.length && !extra.length) return null;
  const blocks = [];
  if (main.length) blocks.push(main.map((f) => f.text.trim()).filter(Boolean).join('\n\n'));
  if (extra.length) {
    const parts = ['Дополнительно:'];
    for (const f of extra) {
      const title = sanitizeName(f.name, 120) || 'файл';
      parts.push(`${title}\n${f.text.trim()}`);
    }
    blocks.push(parts.join('\n\n'));
  }
  if (!main.length) blocks.unshift('Основного текста нет, ниже только дополнительные материалы.');
  let text = blocks.filter(Boolean).join('\n\n').trim();
  const note = `\n\nТекст обрезан по лимиту ${LIMITS.text_max_chars} символов.`;
  let truncated = false;
  if (text.length > LIMITS.text_max_chars) {
    const room = Math.max(0, LIMITS.text_max_chars - note.length);
    text = `${text.slice(0, room).trim()}${note}`;
    truncated = true;
  }
  return {
    text,
    chars: text.length,
    truncated,
    too_short: text.length < LIMITS.text_min_chars,
  };
}

/**
 * Attach composed text to document lectures. Audio lectures are unchanged.
 * Document lectures that stay under the text floor are dropped.
 */
function applyExtractedTexts(lectures, extracted) {
  const out = [];
  let skippedShort = 0;
  let truncated = 0;
  const skipped = [];
  for (const lecture of Array.isArray(lectures) ? lectures : []) {
    if (!lecture || lecture.mode !== 'documents') {
      if (lecture) out.push(lecture);
      continue;
    }
    const files = (lecture.files || []).map((f) => ({ ...f, folder_path: lecture.origin && lecture.origin.folder_path }));
    const composed = composeLectureText(files, extracted);
    if (!composed || composed.too_short) {
      skippedShort += 1;
      const names = (lecture.files || []).map((f) => f && f.name).filter(Boolean);
      skipped.push({ title: lecture.title || '', chars: composed ? composed.chars : 0, unreadable: !composed, names });
      continue;
    }
    if (composed.truncated) truncated += 1;
    out.push({
      ...lecture,
      primary: {
        source_kind: 'text',
        media_kind: 'text',
        name: lecture.title,
        text: composed.text,
        chars: composed.chars,
        truncated: composed.truncated,
      },
      files: (lecture.files || []).map((f) => ({
        name: f.name,
        kind: f.kind,
        role: f.role,
        size_bytes: f.size_bytes,
      })),
    });
  }
  return { lectures: out, skipped_short: skippedShort, truncated, skipped };
}

function dateFromKnown(row) {
  if (!row || typeof row !== 'object') return null;
  if (isValidDate(row.lecture_date)) return row.lecture_date;
  return folderNameDate(row.title) || folderNameDate(row.drive_folder) || folderNameDate(row.origin_path);
}

function knownIndex(rows, folderUrl) {
  const dates = new Set();
  const fileKeys = new Set();
  const driveIds = new Set();
  for (const row of Array.isArray(rows) ? rows : []) {
    const date = dateFromKnown(row);
    if (date) dates.add(date);
    const path = sanitizeName(row.origin_path, 200);
    const url = typeof row.origin_url === 'string' && row.origin_url ? row.origin_url : folderUrl;
    const names = Array.isArray(row.file_names) ? row.file_names : [];
    for (const n of names) {
      const name = sanitizeName(n, 200);
      if (name) fileKeys.add(fileKey(url, path, name));
    }
    if (row.external_file_id) driveIds.add(String(row.external_file_id));
  }
  return { dates, fileKeys, driveIds };
}

function pickPrimary(files) {
  const rank = { audio: 0, video: 1, pdf: 2, docx: 3, text: 4, gdoc: 5 };
  const usable = files.filter((f) => rank[f.kind] != null);
  usable.sort((a, b) => rank[a.kind] - rank[b.kind] || a.name.localeCompare(b.name));
  return usable[0] || null;
}

/**
 * @param {{provider:string, folderUrl:string, listing:object, known?:object[]}} input
 */
function planFolder(input) {
  const provider = input && input.provider === 'yandex' ? 'yandex' : 'gdrive';
  const folderUrl = String((input && input.folderUrl) || '');
  const parsed = provider === 'yandex' ? parseYandexListing(input && input.listing) : parseDriveListing(input && input.listing);
  const known = knownIndex(input && input.known, folderUrl);
  const groups = new Map();
  const types = { audio: 0, video: 0, pdf: 0, docx: 0, pptx: 0, text: 0, other: 0 };
  let totalBytes = 0;
  let sizeUnknown = 0;
  let skippedLimit = 0;
  const mediaDuration = [];

  for (const file of parsed.files) {
    if (file.kind === 'dir') continue;
    const bucket = file.kind === 'gdoc' ? 'text' : Object.prototype.hasOwnProperty.call(types, file.kind) ? file.kind : 'other';
    types[bucket] += 1;
    if (file.size_bytes == null) sizeUnknown += 1;
    else totalBytes += file.size_bytes;
    if (file.kind === 'audio' || file.kind === 'video') mediaDuration.push(file.duration_sec);
    const date = folderNameDate(file.folder_name);
    const key = date ? `d:${date}` : file.folder_name ? `n:${file.folder_name}` : 'root';
    if (!groups.has(key)) {
      groups.set(key, {
        folder_name: file.folder_name,
        lecture_date: date,
        files: [],
      });
    }
    groups.get(key).files.push(file);
  }

  // Undated named subfolders (not YYYY-MM-DD) are not lectures: count as other loose? 
  // They are not root and not dated. Treat their files as not mapped (shown as skipped type "без даты в имени").
  const lectures = [];
  let skippedLectures = 0;
  let skippedFiles = 0;
  let textOnly = 0;
  let undatedFiles = 0;

  for (const group of groups.values()) {
    const dated = !!group.lecture_date;
    const isRoot = !group.folder_name;
    if (!dated && !isRoot) {
      // subfolder without a date in the name: not a lecture
      undatedFiles += group.files.length;
      continue;
    }
    if (dated && known.dates.has(group.lecture_date)) {
      skippedLectures += 1;
      skippedFiles += group.files.length;
      continue;
    }
    const folderPath = isRoot ? '' : group.folder_name;
    const kept = [];
    for (const file of group.files) {
      if (file.kind === 'other') continue;
      const dup = known.fileKeys.has(fileKey(folderUrl, folderPath, file.name))
        || (file.drive_id && known.driveIds.has(file.drive_id));
      if (dup) {
        skippedFiles += 1;
        continue;
      }
      if (!withinLimits(provider, file)) {
        skippedLimit += 1;
        continue;
      }
      kept.push(file);
    }
    if (!kept.length) continue;
    const described = kept.map((f) => ({
      name: f.name,
      kind: f.kind === 'gdoc' ? 'gdoc' : f.kind,
      role: fileRole(f),
      size_bytes: f.size_bytes,
      duration_sec: f.duration_sec,
      url: primaryUrl(provider, folderUrl, f),
      yandex_path: provider === 'yandex' ? f.yandex_path : null,
      source_kind: sourceKindOf(provider),
      drive_id: f.drive_id,
    }));
    const mediaFile = described.find((f) => f.kind === 'audio') || described.find((f) => f.kind === 'video');
    if (mediaFile) {
      lectures.push({
        title: isRoot ? ROOT_TITLE : group.folder_name,
        lecture_date: group.lecture_date,
        origin: { folder_url: folderUrl, folder_path: folderPath },
        queue: true,
        mode: 'audio',
        primary: {
          source_kind: mediaFile.source_kind,
          url: mediaFile.url,
          yandex_path: mediaFile.yandex_path,
          name: mediaFile.name,
          size_bytes: mediaFile.size_bytes,
          duration_sec: mediaFile.duration_sec,
          resolved_kind: mediaFile.kind,
          media_kind: mediaFile.kind === 'video' ? 'video' : 'audio',
          drive_id: mediaFile.drive_id,
        },
        files: described.map(publicFile),
      });
      continue;
    }
    const readable = described.filter((f) => f.role === 'transcript' || f.role === 'document' || f.role === 'summary');
    if (!readable.length) continue;
    textOnly += 1;
    lectures.push({
      title: isRoot ? ROOT_TITLE : group.folder_name,
      lecture_date: group.lecture_date,
      origin: { folder_url: folderUrl, folder_path: folderPath },
      queue: true,
      mode: 'documents',
      primary: null,
      files: described.map(publicFile),
    });
  }

  lectures.sort((a, b) => String(a.lecture_date || '9999').localeCompare(String(b.lecture_date || '9999')) || a.title.localeCompare(b.title));

  let durationSec = null;
  const durationKnown = mediaDuration.length > 0 && mediaDuration.every((d) => d != null);
  if (durationKnown) durationSec = mediaDuration.reduce((s, d) => s + d, 0);

  const overCap = !!(parsed.overCap || parsed.seen > FILE_CAP);
  const rootName = input && input.listing && typeof input.listing === 'object' ? (input.listing.name || input.listing.folder_name || '') : '';
  return {
    provider,
    folder_url: folderUrl,
    folder_name: sanitizeName(rootName, 200) || '',
    file_count: parsed.seen || parsed.files.length,
    over_cap: overCap,
    cap: FILE_CAP,
    types,
    total_bytes: totalBytes,
    size_unknown: sizeUnknown,
    duration_sec: durationKnown ? durationSec : null,
    duration_known: durationKnown,
    lectures: overCap ? [] : lectures,
    text_only: overCap ? 0 : textOnly,
    undated_files: undatedFiles,
    skipped_lectures: skippedLectures,
    skipped_files: skippedFiles,
    skipped_limit: skippedLimit,
    error: parsed.error,
  };
}

/** «Квота: без ограничений.» only when this workspace really has no limit (null). */
function quotaLabel(quota) {
  if (quota === undefined) return '';
  if (quota === null) return 'Квота: без ограничений.';
  return 'Осталось лекций в квоте: ' + Math.max(0, Number(quota) || 0) + '.';
}

function formatBytes(n) {
  if (n == null || !Number.isFinite(Number(n)) || n < 0) return null;
  const v = Number(n);
  const kb = 1024;
  const mb = kb * 1024;
  const gb = mb * 1024;
  const dec = (x) => (Math.round(x * 10) / 10).toString().replace('.', ',');
  if (v >= gb) return `${dec(v / gb)} ГБ`;
  if (v >= mb) return `${dec(v / mb)} МБ`;
  if (v >= kb) return `${Math.round(v / kb)} КБ`;
  return `${Math.round(v)} Б`;
}

function formatMinutes(sec) {
  const minutes = Math.round(Number(sec) / 60);
  if (minutes < 1) return 'меньше минуты';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return `${h} ч ${m} мин`;
  if (h) return `${h} ч`;
  return `${m} мин`;
}

function typeLine(types) {
  const parts = [];
  if (types.audio) parts.push(`аудио ${types.audio}`);
  if (types.video) parts.push(`видео ${types.video}`);
  if (types.pdf) parts.push(`PDF ${types.pdf}`);
  if (types.docx) parts.push(`DOCX ${types.docx}`);
  if (types.pptx) parts.push(`PPTX ${types.pptx}`);
  if (types.text) parts.push(`текст ${types.text}`);
  if (types.other) parts.push(`прочие ${types.other}`);
  return parts.length ? parts.join(', ') : 'нет подходящих файлов';
}

function typeNames(types) {
  const t = types || {};
  const parts = [];
  if (t.audio) parts.push('аудио');
  if (t.video) parts.push('видео');
  if (t.pdf) parts.push('PDF');
  if (t.docx) parts.push('DOCX');
  if (t.pptx) parts.push('PPTX');
  if (t.text) parts.push('текст');
  if (t.other) parts.push('другие');
  return parts.join(', ');
}

/** Short, friendly folder card. No prices, no daily/monthly limit text. */
function summaryText(plan, quota) {
  const p = plan || {};
  const name = sanitizeName(p.folder_name, 80);
  const lines = [name ? '📁 Папка «' + name + '»' : '📁 Папка'];
  if (p.over_cap) {
    lines.push('В папке больше ' + (p.cap || FILE_CAP) + ' файлов. За один раз беру не больше ' + (p.cap || FILE_CAP) + '. Разбейте папку на части и пришлите их отдельно.');
    return lines.join('\n');
  }
  const lectures = p.lectures || [];
  const n = lectures.length;
  const fc = p.file_count || 0;
  const bits = [];
  const tn = typeNames(p.types);
  if (tn) bits.push(tn);
  const size = formatBytes(p.total_bytes);
  if (size) bits.push((p.size_unknown ? 'от ' : '') + size);
  const head = fc + ' ' + folderPlural(fc, 'файл', 'файла', 'файлов') + (bits.length ? ' (' + bits.join(', ') + ')' : '');
  lines.push(n > 0 ? head + ' → ' + n + ' ' + folderPlural(n, 'лекция', 'лекции', 'лекций') : head);
  const shown = lectures.slice(0, 15);
  for (const lecture of shown) {
    const title = sanitizeName(lecture.title, 80) || 'Лекция';
    const kind = lecture.mode === 'documents' ? 'документы' : 'аудио';
    lines.push('• ' + title + ' — ' + kind);
  }
  if (lectures.length > shown.length) lines.push('• и ещё ' + (lectures.length - shown.length));
  const t = p.types || {};
  if ((t.audio || t.video) && p.duration_known && p.duration_sec != null) {
    lines.push('Длительность аудио и видео: ' + formatMinutes(p.duration_sec) + '.');
  }
  if (p.undated_files) {
    lines.push('Файлов в папках без даты в имени: ' + p.undated_files + '. Такие папки лекцией не становятся.');
  }
  const skipL = p.skipped_lectures || 0;
  const skipF = p.skipped_files || 0;
  if (skipL || skipF) {
    const sb = [];
    if (skipL) sb.push(skipL + ' ' + folderPlural(skipL, 'лекция', 'лекции', 'лекций'));
    if (skipF) sb.push(skipF + ' ' + folderPlural(skipF, 'файл', 'файла', 'файлов'));
    lines.push('Пропущено (уже есть): ' + sb.join(', ') + '.');
  }
  if (p.skipped_limit) lines.push('Не подходят по размеру или длительности: ' + p.skipped_limit + '.');
  if (n === 0) {
    lines.push('Новых лекций в этой папке нет.');
    return lines.join('\n');
  }
  if (typeof quota === 'number') {
    const left = Math.max(0, quota);
    if (n > left) {
      lines.push('Не хватит квоты: нужно ' + n + ', осталось ' + left + '.');
      return lines.join('\n');
    }
    lines.push('Спишется ' + n + ' ' + folderPlural(n, 'лекция', 'лекции', 'лекций') + ' из квоты, только если обработка пройдёт успешно. Останется лекций: ' + (left - n) + '.');
  } else {
    lines.push('Спишется ' + n + ' ' + folderPlural(n, 'лекция', 'лекции', 'лекций') + ' из квоты, только если обработка пройдёт успешно.');
  }
  lines.push('Нажмите «Загрузить», чтобы начать.');
  return lines.join('\n');
}

/**
 * Quota of the workspace the lecture will actually be charged to.
 * New course → personal workspace. Existing course → that course's workspace.
 * null = that workspace has no limit. Missing personal falls back to ctx.quota_remaining.
 */
function chargedQuota(data, ctx) {
  const c = ctx || {};
  const d = data || {};
  const isNew = !!(d.created_new_course || (!d.course_id && d.new_course_title));
  if (!isNew && d.course_id && Array.isArray(c.courses)) {
    const course = c.courses.find((x) => x && String(x.id) === String(d.course_id));
    if (course && Object.prototype.hasOwnProperty.call(course, 'quota_remaining')) {
      return course.quota_remaining === null ? null : Number(course.quota_remaining);
    }
  }
  // Personal quota applies to a new course. An existing course without its own
  // figure falls through (undefined) so the caller can use the value it already has.
  if ((isNew || !d.course_id) && Object.prototype.hasOwnProperty.call(c, 'personal_quota_remaining')) {
    return c.personal_quota_remaining === null ? null : Number(c.personal_quota_remaining);
  }
  return undefined;
}

/** Block «Добавить лекцию» only when every writable workspace is a finite zero. */
function intakeQuotaBlocked(ctx) {
  const c = ctx || {};
  const values = [];
  if (Object.prototype.hasOwnProperty.call(c, 'personal_quota_remaining')) values.push(c.personal_quota_remaining);
  else if (c.quota_remaining !== undefined) values.push(c.quota_remaining);
  for (const course of Array.isArray(c.courses) ? c.courses : []) {
    if (course && Object.prototype.hasOwnProperty.call(course, 'quota_remaining')) values.push(course.quota_remaining);
  }
  if (!values.length) return false;
  return values.every((q) => typeof q === 'number' && q <= 0);
}

function flagOn(ctx) {
  const v = ctx && ctx.folder_upload;
  return v === true || v === 't' || v === 'true' || v === 1 || v === '1';
}

module.exports = {
  FILE_CAP,
  ROOT_TITLE,
  FOLDER_CLOSED,
  classifyFolderLink,
  parseYandexListing,
  parseDriveListing,
  planFolder,
  composeLectureText,
  applyExtractedTexts,
  docFileKey,
  summaryText,
  quotaLabel,
  chargedQuota,
  intakeQuotaBlocked,
  flagOn,
  folderNameDate,
  fileKey,
};
