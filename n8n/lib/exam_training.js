'use strict';

/**
 * Glue between psy_08 adapter and exam_session.js (step 3 training).
 * Pure helpers: hydrate/persist mapping for schema 0010, keyboard variants,
 * monthly check-answer gate, Flash check prompt/parse (called by n8n; tests mock).
 *
 * Scratch for own_answer / mid-turn fields lives in psy.exam_intake_sessions.data
 * with `{ train: true, ... }` — no new migration. Route must treat that row as
 * training scratch, not as an open /exam intake dialog.
 */

const { LIMITS } = require('./source_links');
const { splitText, utf8Bytes, validateOutgoing } = require('./channel_core');
const { resolveDetailClick, splitForTelegram } = require('./exam_detail');
const {
  MODES,
  MAX_CHECKS,
  BTN,
  T,
  parseSessionButton,
  startSession,
  step,
  onEffectResult,
  ratingFromChoice,
  applyItemOrder,
} = require('./exam_session');

const PHASE_STATUS = Object.freeze({
  question: 'active',
  etalon: 'awaiting_rating',
  answered: 'awaiting_next',
});

const STATUS_PHASE = Object.freeze({
  active: 'question',
  awaiting_rating: 'etalon',
  awaiting_next: 'answered',
});

const CHECK_MONTHLY_LIMIT = 200;
const MONTHLY_BUDGET_USD = LIMITS.monthly_budget_usd;
const STOP_RATIO = LIMITS.stop_ratio;

const T_MONTHLY = Object.freeze({
  checkExhausted:
    'Лимит проверок ответа на этот месяц исчерпан (200). Эталон выше — оцените ответ сами кнопками 1–4.',
  trainingBusy: 'Сейчас идёт тренировка. Завершите её кнопкой «Стоп» внизу или дойдите до конца, затем нажмите «Экзамен» внизу.',
  chatFileRefuse:
    'Файл из чата в режиме экзамена не принимаю. Список вопросов — текстом сообщения или публичной ссылкой.',
  flagLimit: 'В этом месяце уже отправлено 20 отметок об ошибках. Новые принимаются со следующего месяца.',
  flagFailed: 'Не получилось отметить вопрос. Попробуйте позже.',
  flagNotOwner: 'Отметить ошибку в вопросе может только владелец набора.',
});

const CHECK_SYSTEM =
  'Ты доброжелательный наставник: сверяешь ответ студентки с эталоном по психологии. Не добавляй фактов вне эталона. '
  + 'Пиши по-русски, на «вы», тепло и по делу, 1–2 предложения в comment: сначала скажи, что в ответе верно (если есть), '
  + 'потом чего не хватает. Не используй формулировки вроде «ответ не содержит содержания эталона». '
  + 'Если ответ пустой или вроде «не помню» — verdict "miss", в comment ободри («Ничего страшного, сверьте с эталоном выше») '
  + 'и в missing назови 2–3 главных пункта эталона. '
  + 'Ответ — только JSON: {"verdict":"full"|"partial"|"miss","comment":"кратко по-русски","missing":["пункт"]}';

// ------------------------------------------------------------------ mapping

function parseBullets(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const v = JSON.parse(raw);
      return Array.isArray(v) ? v : [];
    } catch (_e) {
      return [];
    }
  }
  return [];
}

function parseWhyWrong(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch (_e) {
      return {};
    }
  }
  return {};
}

/** DB exam_items (+ optional exam_cards) row → exam_session item. Idempotent on already-mapped items. */
function mapItem(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.item_id != null && row.question != null && (row.choices || row.correct_choice != null || row.etalon != null)
      && row.choice_a == null && row.question_text == null) {
    return row;
  }
  const id = row.item_id != null ? row.item_id : row.id;
  if (id == null) return null;
  const why = row.explanations && typeof row.explanations === 'object'
    ? row.explanations
    : parseWhyWrong(row.why_wrong);
  const choices = row.choices && typeof row.choices === 'object'
    ? row.choices
    : {
        A: row.choice_a,
        B: row.choice_b,
        C: row.choice_c,
        D: row.choice_d,
      };
  const item = {
    item_id: String(id),
    card_id: row.card_id == null ? null : String(row.card_id),
    ordinal: Number(row.ordinal) || 0,
    question: row.question_text != null ? row.question_text : row.question,
    etalon: row.etalon,
    bullets: parseBullets(row.bullets),
    choices,
    correct_choice: row.answer_key != null ? row.answer_key : row.correct_choice,
    explanation: row.explanation_simple != null ? row.explanation_simple : row.explanation,
    explanations: why,
  };
  if (row.card_id != null || row.state != null) {
    item.card = {
      state: Number(row.state) || 0,
      stability: row.stability == null ? null : Number(row.stability),
      difficulty: row.difficulty == null ? null : Number(row.difficulty),
      due: row.due || null,
      last_review_at: row.last_review_at || null,
      reps: Number(row.reps) || 0,
      lapses: Number(row.lapses) || 0,
      elapsed_days: row.elapsed_days == null ? 0 : Number(row.elapsed_days),
      scheduled_days: row.scheduled_days == null ? 0 : Number(row.scheduled_days),
    };
  }
  return item;
}

function phaseFromStatus(status) {
  return STATUS_PHASE[status] || 'question';
}

function statusFromPhase(phase) {
  return PHASE_STATUS[phase] || 'active';
}

function parseScratch(data) {
  if (!data) return null;
  let obj = data;
  if (typeof data === 'string') {
    try {
      obj = JSON.parse(data);
    } catch (_e) {
      return null;
    }
  }
  if (!obj || typeof obj !== 'object' || obj.train !== true) return null;
  return obj;
}

function isTrainScratch(data) {
  return !!parseScratch(data);
}

/**
 * Rebuild reducer state from exam_sessions row + items + optional scratch.
 * @returns {object|null}
 */
function hydrateState(sessionRow, items, scratch, to) {
  if (!sessionRow || !sessionRow.id) return null;
  const list = (Array.isArray(items) ? items : []).map(mapItem).filter(Boolean);
  if (!list.length) return null;
  const sc = parseScratch(scratch) || {};
  const listOrdered = applyItemOrder(list, sc.item_order);
  const index = Math.min(Math.max(Number(sessionRow.cursor) || 0, 0), listOrdered.length - 1);
  const mode = sessionRow.mode === MODES.OWN ? MODES.OWN : MODES.CHOOSE;
  const phase = phaseFromStatus(sessionRow.status);
  const stats = sc.stats && typeof sc.stats === 'object'
    ? sc.stats
    : {
        answered: Number(sessionRow.score_total) || 0,
        choose_total: Number(sc.choose_total) || 0,
        choose_correct: Number(sessionRow.score_correct) || 0,
        own_total: Number(sc.own_total) || 0,
        own_again: Number(sc.own_again) || 0,
      };
  return {
    flow: 'exam_train',
    exam_set_id: sessionRow.exam_set_id == null ? null : String(sessionRow.exam_set_id),
    title: sc.title || null,
    to: to || {
      channel: sessionRow.channel || 'telegram',
      external_chat_id: String(sessionRow.external_chat_id || ''),
    },
    mode,
    items: listOrdered,
    item_order: listOrdered.map((it) => it.item_id),
    index,
    phase,
    asked_at: sc.asked_at || sessionRow.started_at || null,
    own_answer: sc.own_answer == null ? null : String(sc.own_answer),
    last_choice: sc.last_choice || null,
    check_requested: !!sc.check_requested,
    checks_used: Number(sessionRow.check_answer_used) || Number(sc.checks_used) || 0,
    flagged: Array.isArray(sc.flagged) ? sc.flagged.map(String) : [],
    stats,
    results: Array.isArray(sc.results) ? sc.results : [],
    last_event_id: sessionRow.last_callback_id == null ? null : String(sessionRow.last_callback_id),
    expires_at: sc.expires_at || null,
    _session_id: String(sessionRow.id),
  };
}

/** Scratch payload to store in exam_intake_sessions.data (train:true). */
function scratchFromState(state) {
  if (!state) return null;
  return {
    train: true,
    title: state.title || null,
    item_order: Array.isArray(state.item_order)
      ? state.item_order
      : (state.items || []).map((it) => it.item_id),
    own_answer: state.own_answer,
    check_requested: !!state.check_requested,
    checks_used: state.checks_used || 0,
    flagged: Array.isArray(state.flagged) ? state.flagged : [],
    asked_at: state.asked_at,
    last_choice: state.last_choice,
    results: state.results || [],
    stats: state.stats || null,
    choose_total: state.stats ? state.stats.choose_total : 0,
    own_total: state.stats ? state.stats.own_total : 0,
    own_again: state.stats ? state.stats.own_again : 0,
    expires_at: state.expires_at || null,
  };
}

/** Columns for UPDATE/INSERT psy.exam_sessions from reducer state. */
function sessionPatchFromState(state) {
  if (!state) {
    return { status: 'stopped', cursor: 0, score_correct: 0, score_total: 0, check_answer_used: 0, finished: true };
  }
  return {
    status: statusFromPhase(state.phase),
    mode: state.mode,
    cursor: state.index,
    score_correct: state.stats ? state.stats.choose_correct : 0,
    score_total: state.stats ? state.stats.answered : 0,
    check_answer_used: state.checks_used || 0,
    finished: false,
  };
}

// ----------------------------------------------------------- FSRS helpers

/**
 * Build cardPatch using applyQuiz for A–D and review for self-rating 1–4.
 * @param {object} fsrsLib embedded fsrs module
 * @param {object} item
 * @param {object} reviewRow from exam_session
 * @param {string} nowIso
 */
function cardPatchFromReview(fsrsLib, item, reviewRow, nowIso) {
  if (!fsrsLib || !reviewRow || !item) return null;
  let card = item.card || null;
  if (!card && typeof fsrsLib.createCard === 'function') card = fsrsLib.createCard(nowIso);
  if (!card) return null;
  const now = nowIso || reviewRow.reviewed_at || new Date().toISOString();
  let res;
  if (reviewRow.chosen_choice && typeof fsrsLib.applyQuiz === 'function') {
    res = fsrsLib.applyQuiz(card, { correct: !!reviewRow.correct }, now);
  } else if (typeof fsrsLib.review === 'function') {
    res = fsrsLib.review(card, reviewRow.rating, now);
  } else {
    return null;
  }
  return { card_id: item.card_id || null, item_id: item.item_id, ...res.card };
}

// ------------------------------------------------------ check-answer gate

/**
 * Monthly + per-session gate before LLM. Etalon stays visible either way.
 * @returns {{ allow: boolean, reason: string|null, message: string|null }}
 */
function gateCheckAnswer({ remaining, sessionChecks } = {}) {
  const left = remaining == null ? 0 : Number(remaining);
  const used = Number(sessionChecks) || 0;
  if (used >= MAX_CHECKS) {
    return { allow: false, reason: 'session_limit', message: `Проверок в одной тренировке не больше ${MAX_CHECKS}. Оцените ответ сами кнопками 1–4.` };
  }
  if (!Number.isFinite(left) || left <= 0) {
    return { allow: false, reason: 'monthly_limit', message: T_MONTHLY.checkExhausted };
  }
  return { allow: true, reason: null, message: null };
}

function buildCheckPrompt(effect) {
  const e = effect || {};
  const bullets = Array.isArray(e.bullets) ? e.bullets.filter(Boolean).slice(0, 8) : [];
  const user = [
    'ВОПРОС',
    String(e.question || ''),
    '',
    'ЭТАЛОН',
    String(e.etalon || ''),
    '',
    bullets.length ? `ОПОРНЫЕ ПУНКТЫ\n${bullets.map((b) => `• ${b}`).join('\n')}` : '',
    '',
    'ОТВЕТ СТУДЕНТКИ',
    String(e.own_answer || ''),
  ].filter((line, i, arr) => !(line === '' && arr[i - 1] === '')).join('\n');
  return {
    system: CHECK_SYSTEM,
    user,
    request_body: {
      model: 'deepseek-flash',
      messages: [
        { role: 'system', content: CHECK_SYSTEM },
        { role: 'user', content: user },
      ],
      thinking: { type: 'disabled' },
      max_tokens: 400,
      temperature: 0.2,
      response_format: { type: 'json_object' },
      stream: false,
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
}

function parseCheckVerdict(resp, effect) {
  const r = resp || {};
  const choice = (r.choices && r.choices[0]) || {};
  const content = String((choice.message && choice.message.content) || '');
  const obj = parseJsonLoose(content);
  const itemId = effect && effect.item_id != null ? String(effect.item_id) : null;
  if (!obj || typeof obj !== 'object') {
    return { type: 'check_answer', ok: false, item_id: itemId, error: 'bad_json' };
  }
  const verdict = ['full', 'partial', 'miss'].includes(obj.verdict) ? obj.verdict : 'partial';
  const missing = Array.isArray(obj.missing)
    ? obj.missing.filter((m) => typeof m === 'string').map((m) => m.trim()).filter(Boolean).slice(0, 5)
    : [];
  return {
    type: 'check_answer',
    ok: true,
    item_id: itemId,
    verdict,
    comment: typeof obj.comment === 'string' ? obj.comment : '',
    missing,
  };
}

/** Peak DeepSeek flash prices (USD / 1M tokens), same as psy_11. */
function estimateCheckUsage(resp, prices) {
  const P = prices || { miss: 0.3, hit: 0.006, out: 1.2 };
  const r = resp || {};
  const u = r.usage || {};
  const hit = Number(u.prompt_cache_hit_tokens != null
    ? u.prompt_cache_hit_tokens
    : ((u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0)) || 0;
  let miss = u.prompt_cache_miss_tokens != null ? Number(u.prompt_cache_miss_tokens) : null;
  const promptTokens = Number(u.prompt_tokens != null ? u.prompt_tokens : ((miss || 0) + hit)) || 0;
  if (miss == null || !Number.isFinite(miss)) miss = Math.max(promptTokens - hit, 0);
  const completion = Number(u.completion_tokens) || 0;
  const cost = (miss * P.miss + hit * P.hit + completion * P.out) / 1e6;
  return {
    model: r.model || 'deepseek-flash',
    prompt_tokens: promptTokens,
    completion_tokens: completion,
    prompt_cache_hit_tokens: hit,
    cost_usd: Number(cost.toFixed(6)),
  };
}

function budgetAllows(spentMonthUsd, budgetUsd = MONTHLY_BUDGET_USD, stopRatio = STOP_RATIO) {
  const spent = Number(spentMonthUsd);
  if (!Number.isFinite(spent)) return false; // fail closed
  return spent < budgetUsd * stopRatio;
}

// ----------------------------------------------------------- keyboards / render

/**
 * Explicit keyboard_variant for training outs (do not reuse intake variantOf).
 *   ad | rate_check | rate | pair | cancel | plain | plain_mode | plain_main | none
 */
function hasButtons(m) {
  return Array.isArray(m && m.buttons) && m.buttons.some((r) => Array.isArray(r) && r.length);
}

/** Join consecutive leading buttonless messages (e.g. «Открываю…» + «Тренировка…»). */
function mergeLeadingPlains(list) {
  const messages = (Array.isArray(list) ? list : []).filter(
    (m) => m && typeof m.text === 'string' && m.text.trim(),
  );
  if (messages.length < 2) return messages;
  let i = 0;
  const plains = [];
  while (i < messages.length && !hasButtons(messages[i])) {
    plains.push(messages[i]);
    i += 1;
  }
  if (plains.length < 2) return messages;
  const merged = { ...plains[0], text: plains.map((p) => String(p.text).trim()).join('\n\n') };
  return [merged, ...messages.slice(i)];
}

function keyboardVariant(rows) {
  if (!Array.isArray(rows) || !rows.length) return 'none';
  const shape = rows.map((r) => (Array.isArray(r) ? r.length : 0)).join(',');
  // After dropping inline «Стоп»: A–D + mode and ratings + one trailing row share 2,2,1.
  if (shape === '2,2,1') return 'ad';
  // ratings + check + «Подробнее» + «Ошибка в вопросе»
  if (shape === '2,2,1,1,1') return 'rate_check';
  // ratings + (check|more) + (more|flag) — four rows when one of check/flag is absent
  if (shape === '2,2,1,1') return 'rate_more';
  if (shape === '2,2') return 'rate';
  if (shape === '2') return 'pair';
  if (shape === '1') return 'cancel';
  if (shape === '1,1,1') return 'stack3'; // «Дальше» + «Подробнее» + «Ошибка в вопросе»
  if (shape === '1,1') return 'stack2'; // «Дальше» + «Подробнее»|«Ошибка…»
  return 'plain';
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * OutgoingMessage[] → Telegram render items (HTML + splitText + keyboard_variant).
 * Leading plains are merged. Buttons stay only on the last chunk of each message.
 * opts.reply_panel: 'mode' (default, in-flow) | 'main' (stop/finish) — for buttonless messages.
 */
function renderOutgoing(list, fallbackChat, opts) {
  const panel = opts && opts.reply_panel === 'main' ? 'main' : 'mode';
  const out = [];
  const messages = mergeLeadingPlains(list);
  for (const m of messages) {
    if (!m || typeof m.text !== 'string' || !m.text.trim()) continue;
    const chat_id = (m.to && m.to.external_chat_id != null
      ? String(m.to.external_chat_id)
      : fallbackChat == null ? null : String(fallbackChat));
    if (!chat_id) continue;
    const rows = Array.isArray(m.buttons)
      ? m.buttons.filter((r) => Array.isArray(r) && r.length && r.every((b) => b && b.label && b.id))
      : [];
    const inline = rows.map((r) => r.map((b) => ({ text: String(b.label), callback_data: String(b.id) })));
    const chunks = splitText(m.text, LIMITS.telegram_text_limit);
    const parts = chunks.length ? chunks : [m.text];
    for (let i = 0; i < parts.length; i += 1) {
      const last = i === parts.length - 1;
      const kb = last && inline.length ? inline : [];
      let variant;
      if (kb.length) variant = keyboardVariant(rows);
      else if (last) variant = panel === 'main' ? 'plain_main' : 'plain_mode';
      else variant = 'none';
      out.push({
        chat_id,
        out_text: escapeHtml(parts[i]),
        keyboard: kb.length && variant !== 'plain' && variant !== 'none'
          ? { inline_keyboard: kb }
          : null,
        keyboard_variant: variant,
        kb_rows: kb.length,
      });
    }
  }
  return out;
}

function assertExamCallbacks(outgoing) {
  const bad = [];
  for (const m of outgoing || []) {
    validateOutgoing(m);
    for (const row of m.buttons || []) {
      for (const b of row) {
        if (!String(b.id).startsWith('exam:')) bad.push(b.id);
        if (utf8Bytes(b.id) > LIMITS.button_id_max_bytes) bad.push(`len:${b.id}`);
        if (parseSessionButton(b.id) == null && !String(b.id).startsWith('exam:')) bad.push(`parse:${b.id}`);
      }
    }
  }
  return bad;
}

/**
 * One adapter turn: start or step, with monthly check gate and FSRS patch.
 * @param {{op:'start'|'step', to, items, session?, scratch?, event?, start?, fsrs?, now?, check_remaining?, spent_month_usd?, event_id?}} p
 */
function runTurn(p) {
  const params = p || {};
  const fsrsLib = params.fsrs || null;
  const now = params.now != null ? params.now : Date.now();
  const to = params.to;
  const items = (params.items || []).map((row) => {
    if (row && row.choices && row.question != null) return row;
    return mapItem(row);
  }).filter(Boolean);

  if (params.op === 'start') {
    const start = params.start || {};
    const result = startSession({
      to,
      items,
      mode: start.mode || MODES.CHOOSE,
      exam_set_id: start.exam_set_id,
      title: start.title,
      now,
      event_id: params.event_id,
      shuffle: start.shuffle,
      rng: start.rng,
    });
    return finalizeTurn(result, { fsrsLib, now, items });
  }

  const state = hydrateState(params.session, items, params.scratch, to);
  if (!state) {
    return {
      state: null,
      outgoing: to ? [{ to, text: 'Тренировка не запущена. Чтобы начать, нажмите «Экзамен» внизу.' }] : [],
      effects: [],
      reviewRow: null,
      cardPatch: null,
      write_review: false,
      persist: null,
      scratch: null,
      check_llm: null,
    };
  }

  // Idempotent webhook retry
  if (params.event_id != null && state.last_event_id != null
      && String(state.last_event_id) === String(params.event_id)) {
    return {
      state,
      outgoing: [],
      effects: [],
      reviewRow: null,
      cardPatch: null,
      write_review: false,
      persist: sessionPatchFromState(state),
      scratch: scratchFromState(state),
      check_llm: null,
      duplicate: true,
    };
  }

  const event = params.event;
  // Monthly gate before check button hits the reducer (so checks_used is not bumped).
  if (event && event.kind === 'button') {
    const b = parseSessionButton(event.button_id);
    if (b && b.action === 'check') {
      const gate = gateCheckAnswer({
        remaining: params.check_remaining,
        sessionChecks: state.checks_used,
      });
      if (!gate.allow) {
        const ratingRows = [
          [
            { id: BTN.rate(1, state.index), label: '1 · Не вспомнилось' },
            { id: BTN.rate(2, state.index), label: '2 · С трудом' },
          ],
          [
            { id: BTN.rate(3, state.index), label: '3 · Хорошо' },
            { id: BTN.rate(4, state.index), label: '4 · Легко' },
          ],
        ];
        const msg = {
          to: state.to,
          text: gate.message,
          buttons: ratingRows,
          expect: null,
        };
        return {
          state,
          outgoing: [msg],
          effects: [],
          reviewRow: null,
          cardPatch: null,
          write_review: false,
          persist: sessionPatchFromState(state),
          scratch: scratchFromState(state),
          check_llm: null,
          check_blocked: gate.reason,
        };
      }
    }
  }

  const result = step(state, event, { now, fsrs: fsrsLib, event_id: params.event_id });
  return finalizeTurn(result, {
    fsrsLib,
    now,
    items: state.items,
    check_remaining: params.check_remaining,
    spent_month_usd: params.spent_month_usd,
  });
}

function finalizeTurn(result, opts) {
  const o = opts || {};
  let state = result.state;
  let outgoing = result.outgoing || [];
  let effects = result.effects || [];
  let reviewRow = result.reviewRow || null;
  let cardPatch = result.cardPatch || null;

  if (reviewRow && !cardPatch && o.fsrsLib) {
    const item = (state && state.items ? state.items : o.items || [])
      .find((it) => it.item_id === reviewRow.item_id) || null;
    cardPatch = cardPatchFromReview(o.fsrsLib, item, reviewRow, reviewRow.reviewed_at);
  }

  let check_llm = null;
  const checkFx = effects.find((e) => e && e.type === 'check_answer');
  if (checkFx) {
    const gate = gateCheckAnswer({
      remaining: o.check_remaining,
      sessionChecks: (state && state.checks_used != null ? state.checks_used - 1 : 0),
    });
    // checks_used already incremented by reducer; monthly must still allow consume
    if (!gate.allow) {
      const blocked = onEffectResult(state, {
        type: 'check_answer',
        ok: false,
        item_id: checkFx.item_id,
      }, { now: o.now });
      // Replace "failed" with monthly message
      if (blocked.outgoing[0]) blocked.outgoing[0].text = gate.message;
      state = blocked.state;
      outgoing = [...outgoing.filter((m) => !/Проверяю/.test(m.text)), ...blocked.outgoing];
      effects = effects.filter((e) => e.type !== 'check_answer');
      check_llm = null;
    } else if (!budgetAllows(o.spent_month_usd)) {
      const skipped = onEffectResult(state, {
        type: 'check_answer',
        ok: false,
        item_id: checkFx.item_id,
      }, { now: o.now });
      state = skipped.state;
      outgoing = [...outgoing.filter((m) => !/Проверяю/.test(m.text)), ...skipped.outgoing];
      effects = effects.filter((e) => e.type !== 'check_answer');
      check_llm = null;
    } else {
      const prompt = buildCheckPrompt(checkFx);
      check_llm = {
        effect: checkFx,
        request_body: prompt.request_body,
        consume: true,
      };
    }
  }

  const flagFx = effects.find((e) => e && e.type === 'flag_item');
  const detailFx = effects.find((e) => e && e.type === 'show_detail');
  return {
    state,
    outgoing,
    effects,
    reviewRow,
    cardPatch,
    flag_item_id: flagFx ? String(flagFx.item_id) : null,
    show_detail: detailFx
      ? { exam_set_id: detailFx.exam_set_id, item_id: String(detailFx.item_id), index: detailFx.index }
      : null,
    write_review: !!reviewRow,
    persist: state ? sessionPatchFromState(state) : { status: 'done', finished: true, cursor: 0, score_correct: 0, score_total: 0, check_answer_used: 0 },
    scratch: state ? scratchFromState(state) : null,
    check_llm,
    finished: !state,
  };
}

/**
 * The reducer optimistically says «спасибо» when the flag button is tapped; the DB result
 * (flag_exam_item: ok | already_flagged | limit | not_owner | not_found) can override that text.
 * @param {object[]} outgoing messages of the turn
 * @param {{flag_ok?: *, flag_reason?: *, error?: *}|null} row DB result row (null/error -> failure text)
 */
function applyFlagResult(outgoing, row) {
  const list = Array.isArray(outgoing) ? outgoing : [];
  const r = row && typeof row === 'object' ? row : null;
  const ok = !!r && r.error === undefined && (r.flag_ok === true || r.flag_ok === 't' || r.flag_ok === 'true');
  const reason = r && r.flag_reason ? String(r.flag_reason) : '';
  if (ok) return list;
  const text = reason === 'limit' ? T_MONTHLY.flagLimit : reason === 'not_owner' ? T_MONTHLY.flagNotOwner : T_MONTHLY.flagFailed;
  return list.map((m) => (m && m.text === T.flagSent ? { ...m, text } : m));
}

/**
 * Apply LLM (or mock) check result back into the session.
 */
function applyCheckLlm(state, resp, effect, ctx) {
  const verdict = parseCheckVerdict(resp, effect);
  const usage = estimateCheckUsage(resp);
  const applied = onEffectResult(state, verdict, ctx || {});
  return { ...applied, usage, verdict };
}

/** Drop «Подробнее» buttons when the wire flag is off (existing rows/order otherwise unchanged). */
function filterDetailButtons(outgoing, wired) {
  if (wired) return outgoing;
  return (outgoing || []).map((m) => {
    if (!m || !Array.isArray(m.buttons)) return m;
    const buttons = m.buttons
      .map((row) => (row || []).filter((b) => b && !String(b.id || '').startsWith('exam:more')))
      .filter((row) => row.length);
    return { ...m, buttons };
  });
}

/**
 * Append detail texts or a status message after a «Подробнее» tap.
 * `row` is the DB/load result (+ optional enqueue_ok/reason from enqueue_exam_detail_item).
 */
function applyDetailResult(outgoing, to, row) {
  const list = Array.isArray(outgoing) ? outgoing.slice() : [];
  const resolved = resolveDetailClick(row || {});
  if (resolved.action === 'send') {
    for (const t of resolved.texts || []) {
      list.push({ to, text: t, buttons: [], expect: null });
    }
    return list;
  }
  if (resolved.message) list.push({ to, text: resolved.message, buttons: [], expect: null });
  return list;
}

module.exports = {
  PHASE_STATUS,
  STATUS_PHASE,
  CHECK_MONTHLY_LIMIT,
  CHECK_SYSTEM,
  T_MONTHLY,
  applyFlagResult,
  filterDetailButtons,
  applyDetailResult,
  resolveDetailClick,
  splitForTelegram,
  mapItem,
  parseScratch,
  isTrainScratch,
  phaseFromStatus,
  statusFromPhase,
  hydrateState,
  scratchFromState,
  sessionPatchFromState,
  cardPatchFromReview,
  gateCheckAnswer,
  buildCheckPrompt,
  parseCheckVerdict,
  estimateCheckUsage,
  budgetAllows,
  keyboardVariant,
  escapeHtml,
  renderOutgoing,
  mergeLeadingPlains,
  assertExamCallbacks,
  runTurn,
  applyCheckLlm,
  ratingFromChoice,
};
