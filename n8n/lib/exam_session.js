'use strict';

/**
 * Exam training session (step 3): a pure, channel-agnostic reducer, separate from quiz_session.
 * Starts after exam_intake has produced a READY set (`start_training` effect).
 *
 *   startSession({to, items, mode, exam_set_id, title, now}) -> { state, outgoing, ... }
 *   applyChoice(state, 'A'..'D', ctx)       -> { state, outgoing, reviewRow, cardPatch, effects }
 *   submitOwnWords(state, text, ctx)        -> shows etalon + bullets + rating buttons
 *   applySelfRating(state, 1..4, ctx)       -> { state, outgoing, reviewRow, cardPatch, effects }
 *   requestCheckAnswer(state, ctx)          -> effect `check_answer` (cheap LLM, tokens logged by n8n)
 *   applyCheckResult(state, result, ctx)    -> verdict text, rating buttons again
 *   goNext / setMode / stopSession          -> navigation
 *   step(state, event, ctx) / onEffectResult(state, result, ctx)  -> event dispatcher (like intake)
 *
 * Every function returns the same shape:
 *   { state|null, outgoing[], effects[], reviewRow|null, cardPatch|null }
 * `state === null` means "delete the session row" (finished / stopped).
 *
 * Modes: `choose` (A-D) and `own_words` (free recall -> etalon -> self rating 1-4). A question
 * without a valid A-D block is shown as own_words even in `choose` mode. Any free text while a
 * question is on screen (including in `choose` mode, even a single letter A–D / А–Г) is accepted
 * as an own-words answer; A–D choices stay on the inline buttons. Session mode is unchanged,
 * so the next MCQ still shows A–D unless the user switched mode. Own-words questions have no
 * inline keyboard (old `exam:mode:choose` taps still switch back).
 *
 * FSRS: no require() of fsrs/fsrs.js (n8n embeds it as the global `fsrs`). The reducer produces
 * `reviewRow` (matches psy.reviews: rating, correct, chosen_choice, channel) and, when the caller
 * passes `ctx.fsrs` (the embedded library) and the item carries its `card`, `cardPatch` =
 * { card_id, state, stability, difficulty, due, last_review_at, reps, lapses, elapsed_days,
 * scheduled_days } from `fsrs.review(card, rating, now)`. Without `ctx.fsrs`, `cardPatch` is null
 * and the builder node computes it from `reviewRow.rating` (same numbers: 1 Again .. 4 Easy).
 * Channel stays 'telegram' here; the voice channel of phase 2 only needs another `channel` value
 * and another way to produce the rating — the card/review contract does not change.
 *
 * Item: { item_id, card_id?, card?, ordinal?, question, etalon, bullets?[],
 *         choices?{A,B,C,D}, correct_choice?, explanation?, explanations?{A..D} }
 *
 * Button ids (opaque, <= 48 bytes, prefix `exam:`; `:<i>` is the 0-based question index, so a tap
 * on an old message cannot hit the current question):
 *   exam:ans:A|B|C|D[:i]  exam:rate:1|2|3|4[:i]  exam:check[:i]  exam:next[:i]
 *   exam:mode:choose  exam:mode:own  exam:stop
 *   exam:flag[:i]   «Ошибка в вопросе» (effect `flag_item`; the adapter writes it to the DB)
 *   exam:more[:i]   «Подробнее» (effect `show_detail`; detail text is loaded by the adapter, not kept in state)
 *
 * All user-facing text is plain Russian text (no HTML — adapters escape).
 */

const { validateOutgoing, normalizeIncoming, truncateCodePoints, codePointLength } = require('./channel_core');

const PREFIX = 'exam:';
const CHOICES = Object.freeze(['A', 'B', 'C', 'D']);
const MODES = Object.freeze({ CHOOSE: 'choose', OWN: 'own_words' });
const PHASES = Object.freeze(['question', 'answered', 'etalon']);
const RATING = Object.freeze({ Again: 1, Hard: 2, Good: 3, Easy: 4 });
const RATING_LABELS = Object.freeze({ 1: 'Не вспомнилось', 2: 'С трудом', 3: 'Хорошо', 4: 'Легко' });

const SESSION_TTL_MIN = 120;
const MAX_CHECKS = 10;
const MAX_BULLETS = 8;
const TEXT_SAFE_MAX = 3900;

const BTN = Object.freeze({
  MODE_CHOOSE: 'exam:mode:choose',
  MODE_OWN: 'exam:mode:own',
  STOP: 'exam:stop',
  ans: (letter, idx) => `exam:ans:${letter}${idx == null ? '' : `:${idx}`}`,
  rate: (n, idx) => `exam:rate:${n}${idx == null ? '' : `:${idx}`}`,
  check: (idx) => `exam:check${idx == null ? '' : `:${idx}`}`,
  next: (idx) => `exam:next${idx == null ? '' : `:${idx}`}`,
  flag: (idx) => `exam:flag${idx == null ? '' : `:${idx}`}`,
  more: (idx) => `exam:more${idx == null ? '' : `:${idx}`}`,
});

// ------------------------------------------------------------------ ratings

/** Quiz-style rating: right -> Good (3), wrong -> Again (1). Same rule as fsrs.quizRating. */
function ratingFromChoice(correct) {
  if (typeof correct !== 'boolean') throw new TypeError('ratingFromChoice: boolean expected');
  return correct ? RATING.Good : RATING.Again;
}

/** Self rating 1..4 (number or digit string) -> same number; anything else -> null. */
function ratingFromSelf(n) {
  const v = typeof n === 'string' && /^\d$/.test(n.trim()) ? Number(n) : n;
  return Number.isInteger(v) && v >= 1 && v <= 4 ? v : null;
}

/** Thin wrapper around the embedded fsrs library; null when it (or the card) is not available. */
function computeCardPatch(fsrsLib, item, rating, nowIso) {
  if (!fsrsLib || typeof fsrsLib.review !== 'function' || !item) return null;
  let card = item.card || null;
  if (!card && typeof fsrsLib.createCard === 'function') card = fsrsLib.createCard(nowIso);
  if (!card) return null;
  const res = fsrsLib.review(card, rating, nowIso);
  return { card_id: item.card_id || null, ...res.card };
}

// -------------------------------------------------------------------- texts

const T = Object.freeze({
  noItems: 'В этом наборе нет вопросов для тренировки. Создать другой набор — нажмите «Экзамен» внизу.',
  noSession: 'Тренировка не запущена. Чтобы начать, нажмите «Экзамен» внизу.',
  staleButton: 'Эта кнопка устарела — отвечайте на последний вопрос.',
  sessionExpired: 'Время тренировки вышло. Чтобы начать заново, нажмите «Экзамен» внизу.',
  unknownCommand: 'Во время тренировки остановить её можно кнопкой «Стоп» внизу.',
  useButtons: 'Выберите вариант кнопками A–D под вопросом или напишите ответ своими словами.',
  rateFirst: 'Оцените, как удалось вспомнить, кнопками 1–4 под эталоном.',
  nextFirst: 'Нажмите «Дальше», чтобы перейти к следующему вопросу.',
  needOwnMode: 'Этот вопрос в режиме «своими словами»: напишите ответ сообщением.',
  emptyAnswer: 'Напишите ответ сообщением (можно коротко) — например, «не помню».',
  noMcq: 'Для этого вопроса вариантов нет — отвечаем своими словами.',
  checking: 'Проверяю ваш ответ по эталону…',
  checkLimit: `Проверок в одной тренировке не больше ${MAX_CHECKS}. Оцените ответ сами кнопками 1–4.`,
  checkAlready: 'Этот ответ уже проверен. Оцените его кнопками 1–4.',
  checkFailed: 'Не удалось проверить ответ. Оцените его сами кнопками 1–4.',
  flagSent: 'Спасибо! Вопрос отмечен и будет проверен. Пока проверка не закончилась, он остаётся в тренировке.',
  flagAlready: 'Этот вопрос уже отмечен.',
  flagLabel: '⚠️ Ошибка в вопросе',
  moreLabel: 'Подробнее',
  modeChoose: 'Режим: варианты A–D. Начиная со следующего вопроса.',
  modeOwn: 'Режим: своими словами. Начиная со следующего вопроса.',
  ratingHelp: 'Оцените, насколько удалось вспомнить: 1 — не вспомнилось, 2 — с трудом, 3 — хорошо, 4 — легко.',
});

const VERDICTS = Object.freeze({
  full: 'Ответ полный: основное совпадает с эталоном.',
  partial: 'Ответ частично совпадает с эталоном.',
  miss: 'Пока почти ничего не совпало с эталоном.',
});

// ---------------------------------------------------------------- helpers

function clean(str, max) {
  // eslint-disable-next-line no-control-regex
  const s = String(str == null ? '' : str).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]+/g, ' ').replace(/[<>]/g, '').replace(/[ \t]+/g, ' ').trim();
  return max ? truncateCodePoints(s, max) : s;
}

function clip(str, max) {
  const s = clean(str);
  return codePointLength(s) > max ? `${truncateCodePoints(s, max - 1)}…` : s;
}

function fit(text) {
  let s = String(text);
  if (s.length <= TEXT_SAFE_MAX) return s;
  let max = TEXT_SAFE_MAX - 1;
  s = `${truncateCodePoints(s, max)}…`;
  while (s.length > TEXT_SAFE_MAX && max > 10) {
    max -= s.length - TEXT_SAFE_MAX + 1;
    s = `${truncateCodePoints(s, max)}…`;
  }
  return s;
}

function mk(to, text, opts = {}) {
  const m = { to: { channel: to.channel, external_chat_id: to.external_chat_id }, text: fit(text) };
  if (opts.buttons) m.buttons = opts.buttons;
  if (opts.expect !== undefined) m.expect = opts.expect;
  return m;
}

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

function nowMs(ctx) {
  const t = ctx ? toMs(ctx.now) : null;
  return t == null ? Date.now() : t;
}

function out(state, outgoing, extra) {
  return {
    state: state || null,
    outgoing: (outgoing || []).map((m) => validateOutgoing(m)),
    effects: [],
    reviewRow: null,
    cardPatch: null,
    ...(extra || {}),
  };
}

function normalizeChoices(raw) {
  const src = raw.choices && typeof raw.choices === 'object' ? raw.choices : {};
  const choices = {};
  for (const L of CHOICES) {
    const v = src[L] != null ? src[L] : src[L.toLowerCase()] != null ? src[L.toLowerCase()] : raw[`choice_${L.toLowerCase()}`];
    const t = clean(v, 400);
    if (t) choices[L] = t;
  }
  return CHOICES.every((L) => choices[L]) ? choices : null;
}

function normalizeItem(raw, i) {
  if (!raw || typeof raw !== 'object') return null;
  const question = clean(raw.question != null ? raw.question : raw.question_text, 800);
  const id = raw.item_id != null ? raw.item_id : raw.id;
  if (!question || id == null) return null;
  const item = {
    item_id: String(id),
    card_id: raw.card_id == null ? null : String(raw.card_id),
    card: raw.card && typeof raw.card === 'object' ? raw.card : null,
    ordinal: Number.isFinite(Number(raw.ordinal)) ? Number(raw.ordinal) : i + 1,
    question,
    etalon: clean(raw.etalon, 1500),
    bullets: (Array.isArray(raw.bullets) ? raw.bullets : []).map((b) => clean(b, 240)).filter(Boolean).slice(0, MAX_BULLETS),
    choices: null,
    correct_choice: null,
    explanation: clean(raw.explanation, 600),
    explanations: {},
  };
  const choices = normalizeChoices(raw);
  const right = String(raw.correct_choice || '').toUpperCase();
  if (choices && CHOICES.includes(right)) {
    item.choices = choices;
    item.correct_choice = right;
  }
  const ex = raw.explanations || raw.choice_explanations;
  if (ex && typeof ex === 'object') {
    for (const L of CHOICES) {
      const t = clean(ex[L] != null ? ex[L] : ex[L.toLowerCase()], 500);
      if (t) item.explanations[L] = t;
    }
  }
  return item;
}

const hasMcq = (item) => !!(item && item.choices && item.correct_choice);

function effectiveMode(state, item) {
  return state.mode === MODES.CHOOSE && hasMcq(item) ? MODES.CHOOSE : MODES.OWN;
}

function currentItem(state) {
  return state.items[state.index] || null;
}

function freshStats() {
  return { answered: 0, choose_total: 0, choose_correct: 0, own_total: 0, own_again: 0 };
}

function expiresIso(ms) {
  return new Date(ms + SESSION_TTL_MIN * 60 * 1000).toISOString();
}

/** New immutable state with the bookkeeping fields refreshed. */
function bump(state, patch, ctx, eventId) {
  const ms = nowMs(ctx);
  return {
    ...state,
    ...patch,
    last_event_id: eventId == null ? state.last_event_id : String(eventId),
    expires_at: expiresIso(ms),
  };
}

// ---------------------------------------------------------------- rendering

function modeButton(state, item) {
  if (effectiveMode(state, item) === MODES.CHOOSE) return { id: BTN.MODE_OWN, label: 'Ответить своими словами' };
  // Own-words questions have no inline keyboard. `exam:mode:choose` stays in parseSessionButton
  // so a tap on an old «Выбрать ответ» message still switches back.
  return null;
}

function questionMessage(state) {
  const item = currentItem(state);
  const to = state.to;
  const total = state.items.length;
  const mode = effectiveMode(state, item);
  const head = `Вопрос ${state.index + 1} из ${total}`;
  const mb = modeButton(state, item);
  // Inline «Стоп» is omitted: the bottom mode keyboard already has it.
  if (mode === MODES.CHOOSE) {
    const lines = [head, '', item.question, ''];
    for (const L of CHOICES) lines.push(`${L}. ${clip(item.choices[L], 400)}`);
    const i = state.index;
    const rows = [
      [
        { id: BTN.ans('A', i), label: 'A' },
        { id: BTN.ans('B', i), label: 'B' },
      ],
      [
        { id: BTN.ans('C', i), label: 'C' },
        { id: BTN.ans('D', i), label: 'D' },
      ],
    ];
    if (mb) rows.push([mb]);
    return mk(to, lines.join('\n'), { buttons: rows, expect: null });
  }
  const lines = [head, '', item.question, ''];
  if (state.mode === MODES.CHOOSE) lines.push(T.noMcq);
  lines.push('Ответьте своими словами сообщением (можно коротко). Любой текст откроет эталон — например, «не помню».');
  return mk(to, lines.join('\n'), { buttons: [], expect: 'text' });
}

function isFlagged(state, item) {
  return !!(item && Array.isArray(state.flagged) && state.flagged.includes(item.item_id));
}

/** «Подробнее» row (always; the adapter loads text by item_id and may hide the button via a wire flag). */
function withMoreRow(state, rows, index) {
  const idx = index == null ? state.index : index;
  return [...rows, [{ id: BTN.more(idx), label: T.moreLabel }]];
}

/** Rows + «Подробнее» + the «Ошибка в вопросе» row (flag omitted once the current question is flagged). */
function withFlagRow(state, rows) {
  const item = currentItem(state);
  const withMore = withMoreRow(state, rows, state.index);
  if (!item || isFlagged(state, item)) return withMore;
  return [...withMore, [{ id: BTN.flag(state.index), label: T.flagLabel }]];
}

function ratingRows(index) {
  return [
    [
      { id: BTN.rate(1, index), label: `1 · ${RATING_LABELS[1]}` },
      { id: BTN.rate(2, index), label: `2 · ${RATING_LABELS[2]}` },
    ],
    [
      { id: BTN.rate(3, index), label: `3 · ${RATING_LABELS[3]}` },
      { id: BTN.rate(4, index), label: `4 · ${RATING_LABELS[4]}` },
    ],
  ];
}

function etalonMessage(state, item) {
  const lines = ['Ваш ответ принят. Эталон:', '', item.etalon || '[эталон не заполнен]'];
  if (item.bullets.length) {
    lines.push('', 'Ключевое:');
    for (const b of item.bullets) lines.push(`• ${b}`);
  }
  lines.push('', T.ratingHelp);
  const rows = ratingRows(state.index);
  if (state.checks_used < MAX_CHECKS && !state.check_requested) {
    rows.push([{ id: BTN.check(state.index), label: 'Проверь мой ответ' }]);
  }
  return mk(state.to, lines.join('\n'), { buttons: withFlagRow(state, rows), expect: null });
}

function feedbackMessage(state, item, chosen, correct) {
  const right = item.correct_choice;
  const lines = [correct ? '✅ Верно.' : '❌ Неверно.'];
  lines.push(`Правильный ответ: ${right}. ${clip(item.choices[right], 400)}`);
  if (!correct) {
    lines.push(`Ваш вариант: ${chosen}. ${clip(item.choices[chosen], 400)}`);
    if (item.explanations[chosen]) lines.push('', `Почему не ${chosen}: ${item.explanations[chosen]}`);
  }
  const why = item.explanation || item.explanations[right];
  if (why) lines.push('', `Пояснение: ${why}`);
  const last = state.index + 1 >= state.items.length;
  return mk(state.to, lines.join('\n'), {
    buttons: withFlagRow(state, [[{ id: BTN.next(state.index), label: last ? '🏁 Завершить' : 'Дальше ▶' }]]),
    expect: null,
  });
}

function weakOrdinals(results) {
  return results.filter((r) => r.rating === RATING.Again || r.correct === false).map((r) => r.ordinal);
}

function summaryText(state) {
  const s = state.stats;
  const lines = ['Тренировка завершена.'];
  if (!s.answered) {
    lines[0] = 'Тренировка остановлена: ответов пока не было.';
  } else {
    lines.push(`Отвечено вопросов: ${s.answered} из ${state.items.length}.`);
    if (s.choose_total) lines.push(`Варианты A–D: верно ${s.choose_correct} из ${s.choose_total}.`);
    if (s.own_total) lines.push(`Своими словами: ${s.own_total}, из них не вспомнилось: ${s.own_again}.`);
    const weak = weakOrdinals(state.results);
    if (weak.length) lines.push(`Стоит повторить вопросы: ${weak.slice(0, 15).join(', ')}.`);
  }
  lines.push('Новая тренировка — нажмите «Экзамен» внизу.');
  return lines.join('\n');
}

function finish(state, ctx, why) {
  const effects = [
    {
      type: 'finish_exam_session',
      exam_set_id: state.exam_set_id,
      reason: why,
      stats: { ...state.stats, total: state.items.length },
    },
  ];
  return out(null, [mk(state.to, summaryText(state))], { effects });
}

// ------------------------------------------------------------------ session


/**
 * Fisher–Yates copy. `rng` is a 0..1 function (default Math.random).
 * Kept separate from FSRS scheduling so a later weak-first order can reuse it.
 */
function shuffleList(list, rng) {
  const a = (list || []).slice();
  const rand = typeof rng === 'function' ? rng : Math.random;
  for (let i = a.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = a[i];
    a[i] = a[j];
    a[j] = tmp;
  }
  return a;
}

/** Well-rated and not yet due: defer to the end (still shuffled among themselves). */
function isDeferredWellRated(item, now) {
  const c = item && item.card;
  if (!c || !(Number(c.reps) > 0)) return false;
  const due = toMs(c.due);
  return due != null && due > now;
}

/**
 * Per-session order: shuffle, then move currently-due-later well-rated cards
 * to the end so a new run does not start with the same already-known items.
 * Compatible with a later FSRS weak-first scheduler (same item_order slot).
 */
function orderItemsForSession(items, params) {
  const opts = params || {};
  const list = Array.isArray(items) ? items.slice() : [];
  if (opts.shuffle === false) return list;
  const shuffled = shuffleList(list, opts.rng);
  const now = opts.now != null ? (toMs(opts.now) != null ? toMs(opts.now) : opts.now) : Date.now();
  const fresh = [];
  const later = [];
  for (const it of shuffled) {
    if (isDeferredWellRated(it, now)) later.push(it);
    else fresh.push(it);
  }
  if (!fresh.length || !later.length) return shuffled;
  return fresh.concat(later);
}

function applyItemOrder(items, order) {
  const list = Array.isArray(items) ? items.slice() : [];
  if (!Array.isArray(order) || !order.length) return list;
  const byId = new Map();
  for (const it of list) byId.set(String(it.item_id), it);
  const used = new Set();
  const out = [];
  for (const id of order) {
    const it = byId.get(String(id));
    if (it) {
      out.push(it);
      used.add(String(id));
    }
  }
  for (const it of list) {
    if (!used.has(String(it.item_id))) out.push(it);
  }
  return out;
}

/**
 * Open a training session on the first question.
 * @param {{to: object, items: object[], mode?: 'choose'|'own_words', exam_set_id?: string, title?: string, now?: *, event_id?: string}} p
 */
function startSession(p) {
  const params = p || {};
  const to = params.to;
  if (!to || typeof to !== 'object') throw new TypeError('startSession: `to` is required');
  const rawItems = (Array.isArray(params.items) ? params.items : []).map(normalizeItem).filter(Boolean);
  if (!rawItems.length) return out(null, [mk(to, T.noItems)]);
  const ctx = { now: params.now };
  const ms = nowMs(ctx);
  const items = orderItemsForSession(rawItems, {
    shuffle: params.shuffle !== false,
    rng: params.rng,
    now: ms,
  });
  const mode = params.mode === MODES.OWN ? MODES.OWN : MODES.CHOOSE;
  const priorAnswered = rawItems.filter((it) => it.card && Number(it.card.reps) > 0).length;
  const state = {
    flow: 'exam_train',
    exam_set_id: params.exam_set_id == null ? null : String(params.exam_set_id),
    title: params.title ? clean(params.title, 120) : null,
    to: { channel: to.channel, external_chat_id: to.external_chat_id },
    mode,
    items,
    item_order: items.map((it) => it.item_id),
    index: 0,
    phase: 'question',
    asked_at: new Date(ms).toISOString(),
    own_answer: null,
    last_choice: null,
    check_requested: false,
    checks_used: 0,
    flagged: [],
    stats: freshStats(),
    results: [],
    last_event_id: params.event_id == null ? null : String(params.event_id),
    expires_at: expiresIso(ms),
  };
  let headText = state.title
    ? `Тренировка: «${state.title}». Вопросов: ${items.length}. Остановить — «Стоп» внизу.`
    : null;
  if (headText && priorAnswered > 0) {
    headText += `\nРаньше вы уже отвечали на ${priorAnswered} из ${rawItems.length}.`;
  }
  const head = headText ? [mk(to, headText)] : [];
  return out(state, [...head, questionMessage(state)]);
}

function guard(state, ctx) {
  if (!state || !state.to) return null;
  if (ctx && ctx.index != null && Number(ctx.index) !== state.index) {
    return out(state, [mk(state.to, T.staleButton)]);
  }
  return false;
}

function noop(state) {
  return out(state, []);
}

function recordResult(state, item, mode, rating, correct) {
  const stats = { ...state.stats, answered: state.stats.answered + 1 };
  if (mode === MODES.CHOOSE) {
    stats.choose_total += 1;
    if (correct) stats.choose_correct += 1;
  } else {
    stats.own_total += 1;
    if (rating === RATING.Again) stats.own_again += 1;
  }
  const results = [...state.results, { item_id: item.item_id, ordinal: item.ordinal, mode, rating, correct }];
  return { stats, results };
}

function buildReview(state, item, mode, rating, chosen, ctx) {
  const ms = nowMs(ctx);
  const nowIso = new Date(ms).toISOString();
  const askedMs = toMs(state.asked_at);
  const reviewRow = {
    item_id: item.item_id,
    card_id: item.card_id,
    rating,
    correct: rating !== RATING.Again,
    chosen_choice: chosen || null,
    channel: 'telegram',
    mode,
    response_ms: askedMs == null || ms < askedMs ? null : Math.round(ms - askedMs),
    reviewed_at: nowIso,
  };
  return { reviewRow, cardPatch: computeCardPatch(ctx && ctx.fsrs, item, rating, nowIso) };
}

/**
 * choose mode: the user tapped A-D. `ctx.index` (from the button) protects against old messages.
 * @param {object} state
 * @param {string} choice 'A'..'D'
 * @param {{now?: *, fsrs?: object, index?: number, event_id?: string}} [ctx]
 */
function applyChoice(state, choice, ctx = {}) {
  if (!state) return out(null, []);
  const g = guard(state, ctx);
  if (g) return g;
  const letter = String(choice || '').toUpperCase();
  if (!CHOICES.includes(letter)) return out(state, [mk(state.to, T.staleButton)]);
  if (state.phase !== 'question') return noop(state); // double tap
  const item = currentItem(state);
  if (effectiveMode(state, item) !== MODES.CHOOSE) return out(state, [mk(state.to, T.needOwnMode)]);

  const correct = letter === item.correct_choice;
  const rating = ratingFromChoice(correct);
  const { reviewRow, cardPatch } = buildReview(state, item, MODES.CHOOSE, rating, letter, ctx);
  const tally = recordResult(state, item, MODES.CHOOSE, rating, correct);
  const next = bump(state, { ...tally, phase: 'answered', last_choice: letter }, ctx, ctx.event_id);
  return out(next, [feedbackMessage(next, item, letter, correct)], { reviewRow, cardPatch });
}

/**
 * Any free text while a question is shown opens the etalon (same path as own_words,
 * including when the item is currently an A–D question). The card is rated afterwards
 * (applySelfRating). Session `mode` is not changed. A single letter is not treated as a choice.
 * @param {object} state
 * @param {string} text
 * @param {{now?: *, event_id?: string}} [ctx]
 */
function submitOwnWords(state, text, ctx = {}) {
  if (!state) return out(null, []);
  if (state.phase !== 'question') return noop(state);
  const item = currentItem(state);
  const answer = clean(text, 1500);
  if (!answer) return out(state, [mk(state.to, T.emptyAnswer)]);
  const next = bump(state, { phase: 'etalon', own_answer: answer, check_requested: false }, ctx, ctx.event_id);
  return out(next, [etalonMessage(next, item)]);
}

function nextQuestionResult(state, ctx, lead) {
  if (state.index + 1 >= state.items.length) {
    const fin = finish(state, ctx, 'completed');
    return { ...fin, outgoing: [...(lead || []), ...fin.outgoing].map((m) => validateOutgoing(m)) };
  }
  const moved = bump(
    state,
    {
      index: state.index + 1,
      phase: 'question',
      asked_at: new Date(nowMs(ctx)).toISOString(),
      own_answer: null,
      last_choice: null,
      check_requested: false,
    },
    ctx,
  );
  return out(moved, [...(lead || []), questionMessage(moved)]);
}

/**
 * own_words: self rating 1..4 -> review row; moves on to the next question (or the summary).
 * @param {object} state
 * @param {number|string} n 1..4
 * @param {{now?: *, fsrs?: object, index?: number, event_id?: string}} [ctx]
 */
function applySelfRating(state, n, ctx = {}) {
  if (!state) return out(null, []);
  const g = guard(state, ctx);
  if (g) return g;
  const rating = ratingFromSelf(n);
  if (rating == null) return out(state, [mk(state.to, T.staleButton)]);
  if (state.phase === 'question') return out(state, [mk(state.to, T.needOwnMode)]);
  if (state.phase !== 'etalon') return noop(state); // already rated / choose feedback
  const item = currentItem(state);
  const { reviewRow, cardPatch } = buildReview(state, item, MODES.OWN, rating, null, ctx);
  const tally = recordResult(state, item, MODES.OWN, rating, rating !== RATING.Again);
  const rated = bump(state, { ...tally, phase: 'answered' }, ctx, ctx.event_id);
  const ack = mk(state.to, `Записано: ${rating} — ${RATING_LABELS[rating].toLowerCase()}.`);
  const nxt = nextQuestionResult(rated, ctx, [ack]);
  return { ...nxt, reviewRow, cardPatch };
}

/** «Дальше» after the choose-mode feedback. */
function goNext(state, ctx = {}) {
  if (!state) return out(null, []);
  const g = guard(state, ctx);
  if (g) return g;
  if (state.phase === 'question') return out(state, [mk(state.to, T.useButtons)]);
  if (state.phase === 'etalon') return out(state, [mk(state.to, T.rateFirst)]);
  return nextQuestionResult(bump(state, {}, ctx, ctx.event_id), ctx);
}

/** «Проверь мой ответ»: asks n8n for a short LLM check against the etalon (one per answer). */
function requestCheckAnswer(state, ctx = {}) {
  if (!state) return out(null, []);
  const g = guard(state, ctx);
  if (g) return g;
  if (state.phase !== 'etalon') return noop(state);
  if (state.check_requested) return out(state, [mk(state.to, T.checkAlready)]);
  if (state.checks_used >= MAX_CHECKS) return out(state, [mk(state.to, T.checkLimit)]);
  const item = currentItem(state);
  const next = bump(state, { check_requested: true, checks_used: state.checks_used + 1 }, ctx, ctx.event_id);
  const effect = {
    type: 'check_answer',
    exam_set_id: state.exam_set_id,
    item_id: item.item_id,
    question: item.question,
    etalon: item.etalon,
    bullets: item.bullets,
    own_answer: state.own_answer,
  };
  return out(next, [mk(state.to, T.checking)], { effects: [effect] });
}

/**
 * «Ошибка в вопросе»: remembers the flag in the session and asks the adapter to record it (`flag_item`).
 * The question stays in the training; the expert review decides later. One flag per question per session.
 */
function flagItem(state, ctx = {}) {
  if (!state) return out(null, []);
  const g = guard(state, ctx);
  if (g) return g;
  const item = currentItem(state);
  if (!item || state.phase === 'question') return out(state, [mk(state.to, T.staleButton)]);
  if (isFlagged(state, item)) return out(state, [mk(state.to, T.flagAlready)]);
  const flagged = Array.isArray(state.flagged) ? state.flagged : [];
  const next = bump(state, { flagged: [...flagged, item.item_id] }, ctx, ctx.event_id);
  const effect = { type: 'flag_item', exam_set_id: state.exam_set_id, item_id: item.item_id, index: state.index };
  return out(next, [mk(state.to, T.flagSent)], { effects: [effect] });
}

/**
 * «Подробнее»: does NOT change phase/index/scores. Returns effect `show_detail` for the adapter
 * (loads/caches by item_id). A tap on an old message (other index) is allowed — that question's detail.
 */
function requestDetail(state, ctx = {}) {
  if (!state) return out(null, []);
  const idx = ctx.index != null ? Number(ctx.index) : state.index;
  if (!Number.isInteger(idx) || idx < 0 || idx >= state.items.length) {
    return out(state, [mk(state.to, T.staleButton)]);
  }
  const item = state.items[idx];
  if (!item) return out(state, [mk(state.to, T.staleButton)]);
  const effect = {
    type: 'show_detail',
    exam_set_id: state.exam_set_id,
    item_id: item.item_id,
    index: idx,
  };
  // Keep last_event_id for webhook retries, but do not bump phase/index.
  const next = bump(state, {}, ctx, ctx.event_id);
  return out(next, [], { effects: [effect] });
}

/**
 * Outcome of `check_answer`: { type, ok, item_id?, verdict:'full'|'partial'|'miss', comment?, missing?[] }.
 * The check never rates the card: the user still picks 1-4.
 */
function applyCheckResult(state, res, ctx = {}) {
  if (!state || !res || typeof res !== 'object') return out(state || null, []);
  const item = currentItem(state);
  if (state.phase !== 'etalon' || !item || (res.item_id != null && String(res.item_id) !== item.item_id)) return noop(state);
  const rows = withFlagRow(state, ratingRows(state.index));
  if (!res.ok) return out(state, [mk(state.to, T.checkFailed, { buttons: rows, expect: null })]);
  const lines = [VERDICTS[res.verdict] || VERDICTS.partial];
  const comment = clip(res.comment, 600);
  if (comment) lines.push('', comment);
  const missing = (Array.isArray(res.missing) ? res.missing : []).map((m) => clip(m, 200)).filter(Boolean).slice(0, 5);
  if (missing.length) {
    lines.push('', 'Чего не хватает:');
    for (const m of missing) lines.push(`• ${m}`);
  }
  lines.push('', T.ratingHelp);
  return out(state, [mk(state.to, lines.join('\n'), { buttons: rows, expect: null })]);
}

/** Switch mode from the next question on (the unanswered current question is re-shown). */
function setMode(state, mode, ctx = {}) {
  if (!state) return out(null, []);
  const m = mode === MODES.OWN ? MODES.OWN : MODES.CHOOSE;
  if (state.mode === m) return noop(state);
  if (state.phase === 'question') {
    const next = bump(state, { mode: m }, ctx, ctx.event_id);
    return out(next, [questionMessage(next)]);
  }
  const next = bump(state, { mode: m }, ctx, ctx.event_id);
  return out(next, [mk(state.to, m === MODES.OWN ? T.modeOwn : T.modeChoose)]);
}

/** /stop or «Стоп»: summary of what was answered, session row deleted. */
function stopSession(state, ctx = {}) {
  if (!state) return out(null, [], {});
  return finish(state, ctx, 'stopped');
}

// ------------------------------------------------------------- dispatcher

/** Button id -> { action, choice?, rating?, index?, mode? } | null (intake buttons are not ours). */
function parseSessionButton(id) {
  if (typeof id !== 'string' || !id.startsWith(PREFIX)) return null;
  if (id === BTN.STOP) return { action: 'stop' };
  if (id === BTN.MODE_CHOOSE) return { action: 'mode', mode: MODES.CHOOSE };
  if (id === BTN.MODE_OWN) return { action: 'mode', mode: MODES.OWN };
  let m = /^exam:ans:([A-D])(?::(\d{1,4}))?$/.exec(id);
  if (m) return { action: 'ans', choice: m[1], index: m[2] == null ? null : Number(m[2]) };
  m = /^exam:rate:([1-4])(?::(\d{1,4}))?$/.exec(id);
  if (m) return { action: 'rate', rating: Number(m[1]), index: m[2] == null ? null : Number(m[2]) };
  m = /^exam:(check|next|flag|more)(?::(\d{1,4}))?$/.exec(id);
  if (m) return { action: m[1], index: m[2] == null ? null : Number(m[2]) };
  return null;
}

/**
 * Reduce one incoming event for an active training session.
 * @param {object|null} state
 * @param {object} rawEvent IncomingEvent (see channel_core)
 * @param {{now?: *, fsrs?: object}} [ctx]
 */
function step(state, rawEvent, ctx = {}) {
  const event = normalizeIncoming(rawEvent);
  const to = { channel: event.channel, external_chat_id: event.external_chat_id };
  const now = nowMs(ctx);

  if (!state) {
    return out(null, [mk(to, event.kind === 'button' ? T.staleButton : T.noSession)]);
  }
  if (state.last_event_id != null && String(state.last_event_id) === event.event_id) return noop(state); // webhook retry
  const exp = toMs(state.expires_at);
  if (exp != null && exp <= now) return out(null, [mk(to, T.sessionExpired)]);

  const c = { ...ctx, now, event_id: event.event_id };
  if (event.kind === 'command') {
    if (event.command === 'stop') return stopSession(state, c);
    return out(state, [mk(to, T.unknownCommand)]);
  }
  if (event.kind === 'button') {
    const b = parseSessionButton(event.button_id);
    if (!b) return out(state, [mk(to, T.staleButton)]);
    const withIdx = { ...c, index: b.index };
    switch (b.action) {
      case 'stop':
        return stopSession(state, c);
      case 'mode':
        return setMode(state, b.mode, c);
      case 'ans':
        return applyChoice(state, b.choice, withIdx);
      case 'rate':
        return applySelfRating(state, b.rating, withIdx);
      case 'check':
        return requestCheckAnswer(state, withIdx);
      case 'next':
        return goNext(state, withIdx);
      case 'flag':
        return flagItem(state, withIdx);
      case 'more':
        // Old-message taps are allowed: pass index, skip the stale-index guard.
        return requestDetail(state, { ...c, index: b.index != null ? b.index : state.index });
      default:
        return out(state, [mk(to, T.staleButton)]);
    }
  }
  if (event.kind === 'text') {
    if (state.phase === 'question') return submitOwnWords(state, event.text, c);
    return out(state, [mk(to, state.phase === 'etalon' ? T.rateFirst : T.nextFirst)]);
  }
  return out(state, [mk(to, T.useButtons)]);
}

/** Feed an effect outcome (`check_answer`) back into the session. */
function onEffectResult(state, res, ctx = {}) {
  if (res && res.type === 'check_answer') return applyCheckResult(state, res, ctx);
  return out(state || null, []);
}

module.exports = {
  PREFIX,
  CHOICES,
  MODES,
  PHASES,
  RATING,
  RATING_LABELS,
  SESSION_TTL_MIN,
  MAX_CHECKS,
  BTN,
  T,
  ratingFromChoice,
  ratingFromSelf,
  computeCardPatch,
  parseSessionButton,
  startSession,
  shuffleList,
  orderItemsForSession,
  applyItemOrder,
  applyChoice,
  submitOwnWords,
  applySelfRating,
  requestCheckAnswer,
  flagItem,
  requestDetail,
  applyCheckResult,
  goNext,
  setMode,
  stopSession,
  summaryText,
  step,
  onEffectResult,
};
