'use strict';

/**
 * Exam-set intake dialog (step 3, `/exam`): a pure, channel-agnostic reducer.
 * Mirrors lecture_intake (same event / outgoing / effect contract, same session TTL).
 *
 *   step(session, event, ctx)            -> { session', outgoing[], effects[] }
 *   onEffectResult(session, result, ctx) -> { session', outgoing[], effects[] }
 *
 * No side effects: SQL, HTTP (probe / text extraction), the LLM list parser — all of it is
 * done by n8n from the returned `effects`; the outcome comes back through `onEffectResult`.
 * `session' === null` means "delete the session row".
 *
 * Session:  { step, data, last_event_id, expires_at }
 *   step:   pick_course | await_list | confirm_list | await_sources | confirm_prepare
 *   data:   { flow:'exam', to, courses[{id,title}], ready_sets[{id,title,item_count}], offer, offset,
 *             course_id, course_title, list{questions,method,warnings,source_kind,name},
 *             sources[{kind,url,name,resolved_kind,size_bytes}], source{kind,url}, rules,
 *             exam_set_id, attach_left, attach_failed, pending }
 *   `data.flow === 'exam'` tells the router (and this reducer) that the row is NOT a lecture
 *   intake session — both flows share step names (`pick_course`). A foreign session is never
 *   touched here. Links live only in session.data / effects; never in message text.
 *
 * ctx:      { now, courses[{id,title}], quota_remaining (number|null=unlimited),
 *             has_exam_grant (bool), active_exam_set {exam_set_id,status,queue_position}|null,
 *             exam_sets_ready[{id,title,item_count}], to {channel, external_chat_id} }
 *
 * Effects:  probe_source | extract_text | parse_list | create_exam_set | attach_source |
 *           confirm_exam_set | cancel_exam | show_exam_status | start_training
 *   probe_source     { source_kind, url, maybe_folder, purpose:'list'|'kb' }
 *   extract_text     { kind, url, resolved_kind, name, purpose:'list' }
 *   parse_list       { text, source_kind:'text'|'link' }            (cheap LLM, tokens logged by n8n)
 *   create_exam_set  { course_id, questions[{ordinal,text}], list_method, list_source_kind, list_name }
 *   attach_source    { exam_set_id, source_kind, url, resolved_kind, name, size_bytes }  (one per extra file)
 *   confirm_exam_set { exam_set_id }
 *   cancel_exam      { exam_set_id, notify }
 *   start_training   { exam_set_id }   hand-off to exam_session (training itself is a separate reducer)
 *   Chain (list by link): probe_source -> extract_text -> [parse_list] -> confirm_list.
 *   Chain (set):          create_exam_set -> attach_source* -> confirm_prepare -> confirm_exam_set.
 *   Draft set rows are created only at the very end (create_exam_set), the quota is spent by the
 *   server when the set is READY, not here.
 *
 * Button ids (opaque, <= 48 bytes, prefix `exam:` — never `new:`):
 *   exam:course:<idx>  exam:page:<offset>  exam:ok  exam:cancel  exam:skip_src  exam:go
 *   exam:new  exam:train:<idx>   (the last two only in the "train or new set" offer)
 *
 * Chat files are NEVER accepted here (LIMITS.chat_files_enabled stays false): a list comes as
 * message text or a public link. All user-facing text is plain Russian text.
 */

const {
  LIMITS,
  DOC_RESOLVED_KINDS,
  collectSourceUrls,
  stripInvisibleChars,
  normalizeLinkText,
  classifySource,
  checkLimits,
} = require('./source_links');
const { normalizeIncoming, validateOutgoing, truncateCodePoints, codePointLength } = require('./channel_core');
const {
  MIN_QUESTIONS,
  MAX_QUESTIONS,
  MIN_QUESTION_CHARS,
  MAX_QUESTION_CHARS,
  MIN_ASSIST_INPUT_CHARS,
  parseQuestionList,
  needsLlmAssist,
  formatPreview,
} = require('./exam_parse');
const lecture = require('./lecture_intake');

const { sanitizeText } = lecture;

const STEPS = Object.freeze(['pick_course', 'await_list', 'confirm_list', 'await_sources', 'confirm_prepare']);
const PREFIX = 'exam:';
const BTN = Object.freeze({
  OK: 'exam:ok',
  CANCEL: 'exam:cancel',
  SKIP_SRC: 'exam:skip_src',
  GO: 'exam:go',
  NEW: 'exam:new',
  course: (idx) => `exam:course:${idx}`,
  page: (offset) => `exam:page:${offset}`,
  train: (idx) => `exam:train:${idx}`,
});

const FLOW = 'exam';
const MAX_STORED_COURSES = 100;
const MAX_STORED_SETS = 100;
/** Extra knowledge-base files (public links) per exam set. */
const MAX_SOURCES = 3;
/** Pasted list text / extracted list file: chars. */
const LIST_MAX_CHARS = 20000;
const LIST_DOC_MAX_CHARS = 60000;

// -------------------------------------------------------------------- texts

function plural(n, one, few, many) {
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}

const questionsWord = (n) => `${n} ${plural(n, 'вопрос', 'вопроса', 'вопросов')}`;

const ERROR_TEXTS = Object.freeze({
  ...lecture.ERROR_TEXTS,
  pdf_scanned:
    'Похоже, это скан: в файле нет текстового слоя, а картинки я пока не распознаю. Пришлите PDF с выделяемым текстом, DOCX или список вопросов сообщением.',
  too_long_text: 'Файл слишком большой для списка вопросов. Пришлите только сам список экзаменационных вопросов.',
  text_too_short: 'В файле не нашлось текста со списком вопросов.',
  list_not_doc:
    'По ссылке не документ: аудио и видео здесь не подходят. Пришлите список вопросов сообщением или ссылкой на PDF, DOCX или текстовый файл.',
  kb_not_doc:
    'Для материалов нужен документ: PDF, DOCX или текстовый файл. Аудио и видео здесь не подходят — лекции добавляются кнопкой «Добавить лекцию» внизу.',
  pipeline_failed: 'При подготовке набора вопросов что-то пошло не так.',
});

function errorText(code) {
  return ERROR_TEXTS[code] || ERROR_TEXTS.pipeline_failed;
}

const CONFIRM_FAIL_TEXTS = Object.freeze({
  bad_state: 'Этот набор уже недоступен. Чтобы начать заново, нажмите «Экзамен» внизу.',
  not_owner: 'Этот набор недоступен. Чтобы начать заново, нажмите «Экзамен» внизу.',
  no_quota: 'Бесплатные лекции в квоте закончились, подготовить набор пока нельзя.',
  busy_user: 'У вас уже есть набор в подготовке. Новый можно создать, когда он будет готов — нажмите «Экзамен» внизу.',
  budget_stop: 'Достигнут месячный лимит сервиса. Попробуйте в начале следующего месяца.',
  daily_cap: 'Сегодня сервис принял максимум заявок. Попробуйте завтра.',
  too_many_failures:
    'За последние сутки слишком много неудачных попыток. Попробуйте позже или напишите владельцу сервиса.',
});

const CREATE_FAIL_TEXTS = Object.freeze({
  no_quota: 'Бесплатные лекции в квоте закончились, подготовить набор пока нельзя.',
  busy_user: 'У вас уже есть набор в подготовке. Новый можно создать, когда он будет готов — нажмите «Экзамен» внизу.',
  bad_course: 'Курс не найден. Чтобы начать заново, нажмите «Экзамен» внизу.',
  too_few: `В списке должно быть не меньше ${MIN_QUESTIONS} вопросов.`,
});

const T = Object.freeze({
  pickCourse: 'Выберите курс, для которого нужен экзаменационный набор вопросов.',
  noCoursesYet: 'У вас пока нет курсов. Сначала добавьте лекцию: нажмите «Добавить лекцию» внизу — после этого можно готовиться к экзамену.',
  offer: 'У вас есть готовые экзаменационные наборы. Выберите набор для тренировки или создайте новый.',
  offerNoNew: 'У вас есть готовые экзаменационные наборы. Выберите набор для тренировки. Новый набор создать пока нельзя: квота закончилась.',
  noQuota: 'Бесплатные лекции в квоте закончились, новый набор создать пока нельзя.',
  nothingToCancel: 'Сейчас нечего отменять.',
  cancelled: 'Подготовка экзаменационного набора отменена. Квота не затронута.',
  cannotCancelProcessing: 'Этот набор уже готовится — отменить нельзя. Я напишу, когда он будет готов.',
  cancelExamOk: 'Набор отменён. Квота не списана.',
  cancelExamNo: 'Не получилось отменить: набор уже готовится. Я напишу, когда он будет готов.',
  sessionExpired: `Время ожидания (${LIMITS.session_ttl_min} мин) вышло. Чтобы начать заново, нажмите «Экзамен» внизу.`,
  noSession: 'Чтобы подготовить экзамен, нажмите «Экзамен» внизу.',
  staleButton: 'Эта кнопка устарела. Чтобы начать заново, нажмите «Экзамен» внизу.',
  unknownCommand: 'Не знаю такую команду. Экзамен — «Экзамен» внизу, отменить — «Стоп» внизу.',
  otherFlow: 'Сейчас идёт добавление лекции. Завершите его или нажмите «Стоп», затем нажмите «Экзамен» внизу.',
  pressButtons: 'Выберите вариант кнопками ниже или нажмите «Стоп» внизу.',
  pressConfirmList: 'Всё верно? Нажмите «Да, верно» или «Отмена». Чтобы заменить список, пришлите его заново.',
  pressConfirmPrepare: 'Нажмите «Подготовить», чтобы запустить подготовку набора, или «Отмена».',
  multipleLinks: 'В сообщении несколько ссылок — беру первую, остальные пропускаю.',
  chatFilesDisabled:
    'Файлы через чат пока не принимаю. Загрузите файл на Google Диск или Яндекс Диск (доступ по ссылке) и пришлите ссылку — или пришлите список вопросов сообщением',
  chatFilesDisabledKb:
    'Файлы через чат пока не принимаю. Загрузите файл на Google Диск или Яндекс Диск (доступ по ссылке) и пришлите ссылку.',
  needList: `Не получилось найти список: нужно минимум ${MIN_QUESTIONS} пронумерованных вопроса («1. …», «2) …»). Пришлите список сообщением или публичной ссылкой на файл.`,
  listNotRecognized: `Не удалось разобрать список: нужно минимум ${MIN_QUESTIONS} вопроса. Пришлите их пронумерованным списком («1. …», «2. …») — каждый вопрос с новой строки.`,
  listTooLong: `Список слишком длинный: больше ${LIST_MAX_CHARS} символов. Пришлите только вопросы или разделите на части.`,
  listTooShort: `Текста маловато для списка вопросов: нужно не меньше ${LIMITS.exam_list_min_chars} символов или хотя бы ${MIN_QUESTIONS} пронумерованных вопроса («1. …», «2. …»).`,
  tooMany: `В списке больше ${MAX_QUESTIONS} вопросов — это слишком много для одного набора. Разделите список на части.`,
  needSourceLink: 'Не вижу ссылки. Пришлите публичную ссылку на PDF, DOCX или текстовый файл либо нажмите «Без материалов».',
  sourceDup: 'Эта ссылка уже добавлена. Пришлите другую или нажмите «Готово».',
  sourcesFull: `Больше ${MAX_SOURCES} файлов добавить нельзя. Нажмите «Готово».`,
  startTraining: (title) => `Открываю тренировку по набору «${title}».`,
  statusPreparing: 'Набор вопросов готовится: это может занять несколько минут. Я напишу, когда он будет готов. Отменить уже нельзя — дождитесь результата.',
  statusNone: 'Сейчас у вас нет наборов в подготовке. Создать набор или потренироваться — нажмите «Экзамен» внизу.',
  busyNew: 'Новый набор можно создать, когда текущий будет готов.',
  // SQL statuses: collecting | preparing | ready | failed (no draft/queued/processing).
  queued: (pos) =>
    `Набор принят и поставлен в подготовку.${pos > 0 ? ` Перед вами: ${pos}.` : ''} Я напишу, когда он будет готов. Квота спишется, только если подготовка завершится успешно.`,
});

function quotaNote(ctx) {
  if (ctx && ctx.has_exam_grant) return 'Квота лекций не расходуется: у вас есть доступ к экзаменам.';
  const q = ctx ? ctx.quota_remaining : undefined;
  if (q === null) return 'Квота без ограничений.';
  const left = typeof q === 'number' ? ` Осталось лекций в квоте: ${Math.max(0, q)}.` : '';
  return `За успешно подготовленный набор спишется 1 лекция из квоты.${left}`;
}

// ---------------------------------------------------------------- messages

function mk(to, text, opts = {}) {
  const m = { to: { channel: to.channel, external_chat_id: to.external_chat_id }, text };
  if (opts.buttons) m.buttons = opts.buttons;
  if (opts.expect !== undefined) m.expect = opts.expect;
  return m;
}

function cancelRow() {
  return [{ id: BTN.CANCEL, label: 'Отмена' }];
}

function label(str) {
  const t = String(str);
  return codePointLength(t) > LIMITS.button_label_max ? `${truncateCodePoints(t, LIMITS.button_label_max - 1)}…` : t;
}

/** One page of single-button rows + «Назад / Ещё» + `tail` row. <= 4 + 1 + 1 rows. */
function pagedRows(items, offset, idFn, labelFn, tail) {
  const size = LIMITS.course_page_size;
  const start = Math.max(0, Math.min(Number(offset) || 0, Math.max(0, items.length - 1)));
  const rows = [];
  for (let i = start; i < Math.min(items.length, start + size); i += 1) {
    rows.push([{ id: idFn(i), label: label(labelFn(items[i])) }]);
  }
  const nav = [];
  if (start > 0) nav.push({ id: BTN.page(Math.max(0, start - size)), label: '◀ Назад' });
  if (start + size < items.length) nav.push({ id: BTN.page(start + size), label: 'Ещё ▶' });
  if (nav.length) rows.push(nav);
  rows.push(tail);
  return rows;
}

const courseRows = (courses, offset) =>
  pagedRows(courses, offset, BTN.course, (c) => c.title, cancelRow());

function offerRows(sets, offset, canNew) {
  const tail = canNew ? [{ id: BTN.NEW, label: '➕ Новый набор' }, ...cancelRow()] : cancelRow();
  return pagedRows(sets, offset, BTN.train, (s) => `${s.title} · ${s.item_count}`, tail);
}

function pickCourseMessage(to, courses, offset) {
  return mk(to, T.pickCourse, { buttons: courseRows(courses, offset), expect: null });
}

function offerMessage(to, sets, offset, canNew) {
  return mk(to, canNew ? T.offer : T.offerNoNew, { buttons: offerRows(sets, offset, canNew), expect: null });
}

function listPromptMessage(to, courseTitle, ctx) {
  const lines = [
    `Курс: «${courseTitle}».`,
    `Пришлите список экзаменационных вопросов (не меньше ${MIN_QUESTIONS}):`,
    '• сообщением — пронумерованным списком: «1. …», «2) …»;',
    '• или публичной ссылкой на файл со списком: Яндекс Диск, Google Диск или Google Документ («доступ по ссылке»), PDF, DOCX или .txt.',
    'Файлы прямо в чат не принимаю — только текст сообщением или ссылка.',
    quotaNote(ctx),
  ];
  return mk(to, lines.join('\n'), { buttons: [cancelRow()], expect: 'link' });
}

function confirmListMessage(to, list) {
  const n = list.questions.length;
  const lines = [`Нашлось вопросов: ${n}.`, ''];
  lines.push(...formatPreview(list.questions));
  lines.push('');
  if (list.method === 'llm') lines.push('Список разобран автоматически — проверьте, что вопросы не перепутаны и не склеены.');
  lines.push('Всё верно? Если нет — пришлите список заново.');
  return mk(to, lines.join('\n'), {
    buttons: [[{ id: BTN.OK, label: '✅ Да, верно' }, ...cancelRow()]],
    expect: 'link',
  });
}

function sourcesPromptMessage(to, data) {
  const n = data.sources.length;
  const lines = [`Список принят: ${questionsWord(data.list.questions.length)}.`];
  if (!n) {
    lines.push(
      'По желанию добавьте материалы, по которым проверять ответы: публичная ссылка на PDF, DOCX или текстовый файл (Яндекс Диск, Google Диск, «доступ по ссылке»).',
    );
    lines.push(`Можно до ${MAX_SOURCES} файлов, по одной ссылке за раз. Файлы прямо в чат не принимаю.`);
    lines.push('Если материалов нет — нажмите «Без материалов».');
    return mk(to, lines.join('\n'), { buttons: [[{ id: BTN.SKIP_SRC, label: 'Без материалов' }, ...cancelRow()]], expect: 'link' });
  }
  lines.push(`Материалов добавлено: ${n} из ${MAX_SOURCES}. Пришлите ещё ссылку или нажмите «Готово».`);
  return mk(to, lines.join('\n'), { buttons: [[{ id: BTN.GO, label: '▶ Готово' }, ...cancelRow()]], expect: 'link' });
}

function sourceAddedMessage(to, data, name) {
  const n = data.sources.length;
  const named = name ? ` «${name}»` : '';
  const more = n < MAX_SOURCES ? 'Пришлите ещё ссылку или нажмите «Готово».' : 'Это максимум — нажмите «Готово».';
  return mk(to, `Материал${named} добавлен (${n} из ${MAX_SOURCES}). ${more}`, {
    buttons: [[{ id: BTN.GO, label: '▶ Готово' }, ...cancelRow()]],
    expect: 'link',
  });
}

function prepareText(data, quota, hasGrant, failedAttach) {
  const lines = ['Всё готово. Вот что получится:'];
  if (data.course_title) lines.push(`Курс: «${data.course_title}»`);
  lines.push(`Вопросов в списке: ${data.list.questions.length}`);
  const n = data.sources.length - (failedAttach || 0);
  lines.push(`Дополнительных материалов: ${Math.max(0, n)}`);
  if (failedAttach) lines.push(`Не удалось добавить материалов: ${failedAttach}.`);
  lines.push(quotaNote({ has_exam_grant: hasGrant, quota_remaining: quota }));
  lines.push('Нажмите «Подготовить», чтобы запустить подготовку набора.');
  return lines.join('\n');
}

function prepareMessage(to, data, quota, hasGrant, failedAttach) {
  return mk(to, prepareText(data, quota, hasGrant, failedAttach), {
    buttons: [[{ id: BTN.GO, label: '▶ Подготовить' }, ...cancelRow()]],
    expect: null,
  });
}

function statusMessage(to, active) {
  if (active && active.status === 'preparing') return mk(to, T.statusPreparing);
  return mk(to, T.statusNone);
}

// ------------------------------------------------------------------ session

function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const t = Date.parse(value);
    if (!Number.isNaN(t)) return t;
  }
  return null;
}

function ctxNow(ctx) {
  const t = ctx ? toMs(ctx.now) : null;
  return t == null ? Date.now() : t;
}

function expiresIso(nowMs) {
  return new Date(nowMs + LIMITS.session_ttl_min * 60 * 1000).toISOString();
}

function makeSession(stepName, data, eventId, nowMs) {
  return {
    step: stepName,
    data: { flow: FLOW, ...data },
    last_event_id: eventId == null ? null : String(eventId),
    expires_at: expiresIso(nowMs),
  };
}

function result(session, outgoing, effects) {
  const out = (outgoing || []).map((m) => validateOutgoing(m));
  return { session: session || null, outgoing: out, effects: effects || [] };
}

function cancelEffect(examSetId, notify) {
  return { type: 'cancel_exam', exam_set_id: examSetId, notify: !!notify };
}

function isExamSession(session) {
  return !!(session && session.data && session.data.flow === FLOW);
}

/** Button id -> { action, idx?, offset? } | null. Only intake buttons; training buttons live in exam_session. */
function parseExamButton(id) {
  if (typeof id !== 'string' || !id.startsWith(PREFIX)) return null;
  if (id === BTN.OK) return { action: 'ok' };
  if (id === BTN.CANCEL) return { action: 'cancel' };
  if (id === BTN.SKIP_SRC) return { action: 'skip_src' };
  if (id === BTN.GO) return { action: 'go' };
  if (id === BTN.NEW) return { action: 'new' };
  const m = /^exam:(course|page|train):(\d{1,6})$/.exec(id);
  if (!m) return null;
  if (m[1] === 'page') return { action: 'page', offset: Number(m[2]) };
  return { action: m[1], idx: Number(m[2]) };
}

function normalizeCourses(list) {
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c || c.id == null) continue;
    out.push({ id: String(c.id), title: sanitizeText(c.title, LIMITS.course_title_max) || 'Курс' });
    if (out.length >= MAX_STORED_COURSES) break;
  }
  return out;
}

function normalizeSets(list) {
  const out = [];
  for (const s of Array.isArray(list) ? list : []) {
    if (!s || s.id == null) continue;
    out.push({
      id: String(s.id),
      title: sanitizeText(s.title, LIMITS.course_title_max) || 'Экзамен',
      item_count: Math.max(0, Number(s.item_count) || 0),
    });
    if (out.length >= MAX_STORED_SETS) break;
  }
  return out;
}

/** Can the user start a NEW set? (grant, unlimited / unknown quota, or quota left). */
function canCreate(ctx) {
  if (ctx && ctx.has_exam_grant) return true;
  const q = ctx ? ctx.quota_remaining : undefined;
  return !(typeof q === 'number' && q <= 0);
}

function sessionBump(env, patchData, stepName) {
  const { session, event, now } = env;
  return makeSession(stepName || session.step, { ...session.data, ...(patchData || {}) }, event.event_id, now);
}

function pendingSetEffects(session) {
  return session && session.data && session.data.exam_set_id ? [cancelEffect(session.data.exam_set_id, false)] : [];
}

// ---------------------------------------------------------------- the reducer

function startExam(env) {
  const { to, ctx, event, now, session } = env;
  const active = ctx.active_exam_set;
  const effects = pendingSetEffects(session);
  // collecting = draft set not yet confirmed; preparing = jobs running (not cancellable from dialog).
  if (active && active.status === 'collecting' && active.exam_set_id) effects.push(cancelEffect(active.exam_set_id, false));
  if (active && active.status === 'preparing') {
    return result(session, [statusMessage(to, active), mk(to, T.busyNew)], []);
  }
  const courses = normalizeCourses(ctx.courses);
  const ready = normalizeSets(ctx.exam_sets_ready);
  const creatable = canCreate(ctx);
  if (!ready.length && !creatable) return result(null, [mk(to, T.noQuota)], effects);
  if (!courses.length && !ready.length) return result(null, [mk(to, T.noCoursesYet)], effects);

  const base = { to, courses, ready_sets: ready, offset: 0, sources: [], pending: null };
  if (ready.length) {
    const next = makeSession('pick_course', { ...base, offer: true }, event.event_id, now);
    return result(next, [offerMessage(to, ready, 0, creatable && courses.length > 0)], effects);
  }
  const next = makeSession('pick_course', { ...base, offer: false }, event.event_id, now);
  return result(next, [pickCourseMessage(to, courses, 0)], effects);
}

function cancelFlow(env, { announce = true } = {}) {
  const { to, session } = env;
  return result(null, announce ? [mk(to, T.cancelled)] : [], pendingSetEffects(session));
}

function handleCommand(env) {
  const { event, to, ctx, session } = env;
  switch (event.command) {
    case 'exam':
      return startExam(env);
    case 'stop':
    case 'cancel': {
      if (session) return cancelFlow(env);
      const active = ctx.active_exam_set;
      // Only a collecting (unconfirmed) set can be released; preparing runs to completion.
      if (active && active.status === 'collecting' && active.exam_set_id) {
        return result(null, [], [cancelEffect(active.exam_set_id, true)]);
      }
      if (active && active.status === 'preparing') return result(null, [mk(to, T.cannotCancelProcessing)], []);
      return result(null, [mk(to, T.nothingToCancel)], []);
    }
    case 'exam_status': {
      if (ctx.active_exam_set === undefined) return result(session, [], [{ type: 'show_exam_status' }]);
      return result(session, [statusMessage(to, ctx.active_exam_set)], []);
    }
    default:
      return result(session, [mk(to, T.unknownCommand)], []);
  }
}

function handleButton(env) {
  const { event, to, ctx, session } = env;
  const b = parseExamButton(event.button_id);
  if (!b) return result(session, [mk(to, T.staleButton)], []);
  if (b.action === 'cancel') return cancelFlow(env);

  const data = session.data || {};
  const stale = () => result(sessionBump(env, {}), [mk(to, T.staleButton)], []);

  if (session.step === 'pick_course') {
    const courses = data.courses || [];
    const sets = data.ready_sets || [];
    const creatable = canCreate(ctx) && courses.length > 0;
    if (data.offer) {
      if (b.action === 'page') {
        const offset = Math.min(b.offset, Math.max(0, sets.length - 1));
        return result(sessionBump(env, { offset }), [offerMessage(to, sets, offset, creatable)], []);
      }
      if (b.action === 'new') {
        if (!creatable) return result(sessionBump(env, {}), [mk(to, T.noQuota)], []);
        return result(sessionBump(env, { offer: false, offset: 0 }), [pickCourseMessage(to, courses, 0)], []);
      }
      if (b.action === 'train') {
        const set = sets[b.idx];
        if (!set) return stale();
        return result(null, [mk(to, T.startTraining(set.title))], [{ type: 'start_training', exam_set_id: set.id }]);
      }
      return result(session, [mk(to, T.staleButton)], []);
    }
    if (b.action === 'page') {
      const offset = Math.min(b.offset, Math.max(0, courses.length - 1));
      return result(sessionBump(env, { offset }), [pickCourseMessage(to, courses, offset)], []);
    }
    if (b.action === 'course') {
      const course = courses[b.idx];
      if (!course) return stale();
      const next = sessionBump(env, { course_id: course.id, course_title: course.title }, 'await_list');
      return result(next, [listPromptMessage(to, course.title, ctx)], []);
    }
    return result(session, [mk(to, T.staleButton)], []);
  }

  if (session.step === 'confirm_list' && b.action === 'ok') {
    if (!data.list) return stale();
    const next = sessionBump(env, { sources: [], source: null, pending: null }, 'await_sources');
    return result(next, [sourcesPromptMessage(to, next.data)], []);
  }

  if (session.step === 'await_sources' && (b.action === 'skip_src' || b.action === 'go')) {
    if (data.pending) return result(session, [], []); // probe in flight
    if (!data.list) return stale();
    const sources = b.action === 'skip_src' ? [] : data.sources || [];
    const next = sessionBump(env, { sources, pending: 'create_set' }, 'confirm_prepare');
    return result(next, [], [createSetEffect(next.data)]);
  }

  if (session.step === 'confirm_prepare' && b.action === 'go') {
    if (data.pending) return result(session, [], []); // double tap / create / attach in flight
    if (!data.exam_set_id) return stale();
    return result(sessionBump(env, { pending: 'confirm' }), [], [{ type: 'confirm_exam_set', exam_set_id: data.exam_set_id }]);
  }
  return result(session, [mk(to, T.staleButton)], []);
}

function createSetEffect(data) {
  return {
    type: 'create_exam_set',
    course_id: data.course_id,
    questions: data.list.questions.map((q) => ({ ordinal: q.ordinal, text: q.text })),
    list_method: data.list.method,
    list_source_kind: data.list.source_kind,
    list_name: data.list.name || null,
  };
}

// ---- list input (message text or public link)

/** Questions from the LLM (strings or {text}) -> clean {ordinal,text}[]; keeps only usable ones. */
function normalizeLlmQuestions(list) {
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const src = raw && typeof raw === 'object' ? raw.text : raw;
    let text = String(src == null ? '' : src).replace(/\s+/g, ' ').trim();
    if (codePointLength(text) < MIN_QUESTION_CHARS) continue;
    if (codePointLength(text) > MAX_QUESTION_CHARS) text = truncateCodePoints(text, MAX_QUESTION_CHARS);
    out.push({ ordinal: out.length + 1, text });
    if (out.length >= MAX_QUESTIONS) break;
  }
  return out;
}

function backToList(session, extra) {
  return { ...session, step: 'await_list', data: { ...session.data, pending: null, source: null, rules: null, extract: null, ...(extra || {}) } };
}

function listError(session, to, text) {
  return result(backToList(session), [mk(to, text, { buttons: [cancelRow()], expect: 'link' })], []);
}

function confirmListResult(session, to, parsed, meta) {
  const list = {
    questions: parsed.questions,
    method: meta.method,
    warnings: parsed.warnings || [],
    source_kind: meta.source_kind,
    name: meta.name || null,
  };
  const next = {
    ...session,
    step: 'confirm_list',
    data: { ...session.data, list, pending: null, source: null, rules: null, extract: null },
  };
  return result(next, [confirmListMessage(to, list)], []);
}

/**
 * Rules result -> next state. `session` is already bumped to await_list.
 * Good rules result -> confirm; messy / failed but non-trivial input -> parse_list (LLM);
 * otherwise a hint.
 */
function afterParse(session, to, parsed, text, meta) {
  if (parsed.error === 'too_many') return listError(session, to, T.tooMany);
  if (parsed.ok && !needsLlmAssist(parsed)) return confirmListResult(session, to, parsed, { ...meta, method: 'rules' });
  const big = parsed.meta && parsed.meta.input_chars >= MIN_ASSIST_INPUT_CHARS;
  if (big) {
    const next = {
      ...session,
      data: { ...session.data, pending: 'parse', rules: parsed.ok ? parsed : null, list_meta: meta },
    };
    return result(next, [], [{ type: 'parse_list', text, source_kind: meta.source_kind }]);
  }
  if (parsed.ok) return confirmListResult(session, to, parsed, { ...meta, method: 'rules' });
  const chars = codePointLength(String(text || '').trim());
  if (chars < LIMITS.exam_list_min_chars) return listError(session, to, T.listTooShort);
  return listError(session, to, meta.source_kind === 'link' ? T.listNotRecognized : T.needList);
}

function handleListText(env) {
  const { event, to } = env;
  const raw = stripInvisibleChars(String(event.text || ''));
  const base = sessionBump(env, { list: null, sources: [], exam_set_id: null }, 'await_list');
  if (codePointLength(raw.trim()) > LIST_MAX_CHARS) return listError(base, to, T.listTooLong);

  const parsed = parseQuestionList(raw);
  if (parsed.ok || parsed.error === 'too_many') return afterParse(base, to, parsed, raw, { source_kind: 'text' });

  const urls = collectSourceUrls(normalizeLinkText(raw), event.link_urls);
  if (urls.length) {
    const cls = classifySource(urls[0]);
    if (cls.error) return listError(base, to, errorText(cls.error));
    const outgoing = urls.length > 1 ? [mk(to, T.multipleLinks)] : [];
    const next = { ...base, data: { ...base.data, pending: 'probe_list', source: { kind: cls.kind, url: cls.canonical } } };
    return result(next, outgoing, [
      { type: 'probe_source', source_kind: cls.kind, url: cls.canonical, maybe_folder: !!cls.maybe_folder, purpose: 'list' },
    ]);
  }
  return afterParse(base, to, parsed, raw, { source_kind: 'text' });
}

function handleListFile(env) {
  // Chat files are never accepted (LIMITS.chat_files_enabled stays false); step is unchanged.
  const { to } = env;
  return result(sessionBump(env, {}), [mk(to, T.chatFilesDisabled, { buttons: [cancelRow()], expect: 'link' })], []);
}

// ---- extra knowledge-base sources (public links only)

function sourcesError(session, to, text) {
  const data = { ...session.data, pending: null, source: null };
  const next = { ...session, step: 'await_sources', data };
  const rows = data.sources && data.sources.length
    ? [[{ id: BTN.GO, label: '▶ Готово' }, ...cancelRow()]]
    : [[{ id: BTN.SKIP_SRC, label: 'Без материалов' }, ...cancelRow()]];
  return result(next, [mk(to, text, { buttons: rows, expect: 'link' })], []);
}

function handleSourceText(env) {
  const { event, to, session } = env;
  const data = session.data;
  const sources = data.sources || [];
  const urls = collectSourceUrls(normalizeLinkText(stripInvisibleChars(String(event.text || ''))), event.link_urls);
  if (!urls.length) return sourcesError(sessionBump(env, {}), to, T.needSourceLink);
  if (sources.length >= MAX_SOURCES) return sourcesError(sessionBump(env, {}), to, T.sourcesFull);
  const cls = classifySource(urls[0]);
  if (cls.error) return sourcesError(sessionBump(env, {}), to, errorText(cls.error));
  if (sources.some((s) => s.url === cls.canonical)) return sourcesError(sessionBump(env, {}), to, T.sourceDup);
  const outgoing = urls.length > 1 ? [mk(to, T.multipleLinks)] : [];
  const next = sessionBump(env, { pending: 'probe_kb', source: { kind: cls.kind, url: cls.canonical } });
  return result(next, outgoing, [
    { type: 'probe_source', source_kind: cls.kind, url: cls.canonical, maybe_folder: !!cls.maybe_folder, purpose: 'kb' },
  ]);
}

function handleSourceFile(env) {
  const { to } = env;
  const data = env.session.data;
  const rows = data.sources && data.sources.length
    ? [[{ id: BTN.GO, label: '▶ Готово' }, ...cancelRow()]]
    : [[{ id: BTN.SKIP_SRC, label: 'Без материалов' }, ...cancelRow()]];
  return result(sessionBump(env, {}), [mk(to, T.chatFilesDisabledKb, { buttons: rows, expect: 'link' })], []);
}

/**
 * Reduce one incoming event.
 * @param {object|null} session
 * @param {object} rawEvent IncomingEvent (see channel_core)
 * @param {object} [ctx]
 */
function step(session, rawEvent, ctx = {}) {
  const event = normalizeIncoming(rawEvent);
  const to = { channel: event.channel, external_chat_id: event.external_chat_id };
  const now = ctxNow(ctx);

  if (session && !isExamSession(session)) {
    // Training scratch (data.train) lives in the same table; it is not an intake dialog.
    // Drop it so /exam can start after a training was stopped without clearing the row.
    if (session.data && session.data.train === true) {
      session = null;
    } else {
      // A lecture-intake-shaped session: never mutate it.
      const foreignAlive = (() => {
        const t = toMs(session.expires_at);
        return t == null || t > now;
      })();
      if (foreignAlive) {
        const text = event.kind === 'command' && event.command === 'exam' ? T.otherFlow : null;
        return result(session, text ? [mk(to, text)] : [], []);
      }
      session = null; // expired foreign row: it will be replaced
    }
  }

  // webhook retry: same event already applied to this session
  if (session && session.last_event_id != null && String(session.last_event_id) === event.event_id) {
    return result(session, [], []);
  }

  const expiresAt = session ? toMs(session.expires_at) : null;
  const expired = !!session && expiresAt != null && expiresAt <= now;
  const live = session && !expired ? session : null;
  const env = { event, to, ctx, now, session: live };

  if (event.kind === 'command') {
    if (expired) {
      // release a draft set left by the expired session, then handle the command with no session
      const effects = pendingSetEffects(session);
      if (event.command === 'cancel' || event.command === 'stop') return result(null, [mk(to, T.nothingToCancel)], effects);
      return withEffects(handleCommand({ ...env, session: null }), effects);
    }
    return handleCommand(env);
  }

  if (!live) {
    const effects = expired ? pendingSetEffects(session) : [];
    return result(null, [mk(to, expired ? T.sessionExpired : event.kind === 'button' ? T.staleButton : T.noSession)], effects);
  }

  if (event.kind === 'button') return handleButton(env);

  const bump = (text, opts) => result(sessionBump(env, {}), [mk(to, text, opts)], []);
  switch (live.step) {
    case 'pick_course': {
      const d = live.data;
      const buttons = d.offer
        ? offerRows(d.ready_sets || [], d.offset || 0, canCreate(ctx) && (d.courses || []).length > 0)
        : courseRows(d.courses || [], d.offset || 0);
      return bump(T.pressButtons, { buttons, expect: null });
    }
    case 'await_list':
    case 'confirm_list':
      if (live.data.pending) return result(live, [], []); // probe / extract / parse in flight
      return event.kind === 'file' ? handleListFile(env) : handleListText(env);
    case 'await_sources':
      if (live.data.pending) return result(live, [], []);
      return event.kind === 'file' ? handleSourceFile(env) : handleSourceText(env);
    case 'confirm_prepare':
      if (live.data.pending) return result(live, [], []);
      return bump(T.pressConfirmPrepare, { buttons: [[{ id: BTN.GO, label: '▶ Подготовить' }, ...cancelRow()]], expect: null });
    default:
      return result(null, [mk(to, T.noSession)], []);
  }
}

function withEffects(res, extra) {
  return { ...res, effects: [...extra, ...res.effects] };
}

// ------------------------------------------------------- effect results

function stray(session, res) {
  // user cancelled / session expired while a draft set was being created: release it
  if (res && res.type === 'create_exam_set' && res.ok && res.exam_set_id) {
    return result(session, [], [cancelEffect(res.exam_set_id, false)]);
  }
  return result(session, [], []);
}

function onProbeList(session, res, to) {
  if (res.ok === false || res.ok == null) return listError(session, to, errorText(res.error || 'download_failed'));
  const kind = session.data.source && session.data.source.kind;
  const resolved = DOC_RESOLVED_KINDS.includes(res.resolved_kind) ? res.resolved_kind : null;
  if (!resolved) return listError(session, to, errorText('list_not_doc'));
  const lim = checkLimits({ kind, size_bytes: res.size_bytes, resolved_kind: resolved, pages: res.pages });
  if (!lim.ok) return listError(session, to, errorText(lim.error));
  const name = res.name ? sanitizeText(res.name, 120) : null;
  const effect = { type: 'extract_text', kind, url: session.data.source.url, resolved_kind: resolved, name, purpose: 'list' };
  return result({ ...session, data: { ...session.data, pending: 'extract_list', extract: { resolved_kind: resolved, name } } }, [], [effect]);
}

function onExtractList(session, res, to) {
  const meta = session.data.extract || {};
  if (!res.ok) return listError(session, to, errorText(res.error || 'download_failed'));
  const text = stripInvisibleChars(String(res.text == null ? '' : res.text));
  const chars = codePointLength(text.trim());
  if (!chars) return listError(session, to, errorText('text_too_short'));
  const pages = Number(res.pages);
  if (chars > LIST_DOC_MAX_CHARS || (Number.isFinite(pages) && pages > LIMITS.doc_max_pages)) {
    return listError(session, to, errorText('too_long_text'));
  }
  const name = res.name ? sanitizeText(res.name, 120) : meta.name || null;
  const parsed = parseQuestionList(text);
  return afterParse({ ...session, data: { ...session.data, extract: null } }, to, parsed, text, { source_kind: 'link', name });
}

function onParseList(session, res, to) {
  const data = session.data;
  const meta = data.list_meta || { source_kind: 'text' };
  const rules = data.rules;
  const llm = res.ok ? normalizeLlmQuestions(res.questions) : [];
  if (llm.length >= MIN_QUESTIONS) {
    return confirmListResult(session, to, { questions: llm, warnings: [] }, { ...meta, method: 'llm' });
  }
  if (rules && rules.ok) return confirmListResult(session, to, rules, { ...meta, method: 'rules' });
  return listError(session, to, T.listNotRecognized);
}

function onProbeKb(session, res, to) {
  if (res.ok === false || res.ok == null) return sourcesError(session, to, errorText(res.error || 'download_failed'));
  const src = session.data.source;
  const kind = src && src.kind;
  const resolved = DOC_RESOLVED_KINDS.includes(res.resolved_kind) ? res.resolved_kind : null;
  if (!resolved) return sourcesError(session, to, errorText('kb_not_doc'));
  const lim = checkLimits({ kind, size_bytes: res.size_bytes, resolved_kind: resolved, pages: res.pages });
  if (!lim.ok) return sourcesError(session, to, errorText(lim.error));
  const name = res.name ? sanitizeText(res.name, 120) : null;
  const entry = {
    kind,
    url: src.url,
    name,
    resolved_kind: resolved,
    size_bytes: res.size_bytes == null ? null : res.size_bytes,
  };
  const data = { ...session.data, sources: [...(session.data.sources || []), entry], pending: null, source: null };
  return result({ ...session, step: 'await_sources', data }, [sourceAddedMessage(to, data, name)], []);
}

function onCreateSet(session, res, to, ctx) {
  const data = session.data;
  if (!res.ok) {
    const text = CREATE_FAIL_TEXTS[res.error] || errorText('internal');
    if (res.error === 'no_quota' || res.error === 'busy_user' || res.error === 'bad_course') {
      return result(null, [mk(to, text)], []);
    }
    return sourcesError({ ...session, step: 'await_sources' }, to, text);
  }
  if (!res.exam_set_id) return sourcesError({ ...session, step: 'await_sources' }, to, errorText('internal'));
  const quota = res.quota_remaining !== undefined ? res.quota_remaining : ctx.quota_remaining;
  const sources = data.sources || [];
  const base = { ...data, exam_set_id: res.exam_set_id, quota_remaining: quota === undefined ? null : quota };
  if (!sources.length) {
    const next = { ...session, step: 'confirm_prepare', data: { ...base, pending: null, attach_left: 0, attach_failed: 0 } };
    return result(next, [prepareMessage(to, next.data, quota, !!ctx.has_exam_grant, 0)], []);
  }
  const next = { ...session, step: 'confirm_prepare', data: { ...base, pending: 'attach', attach_left: sources.length, attach_failed: 0 } };
  const effects = sources.map((s) => ({
    type: 'attach_source',
    exam_set_id: res.exam_set_id,
    source_kind: s.kind,
    url: s.url,
    resolved_kind: s.resolved_kind,
    name: s.name,
    size_bytes: s.size_bytes,
  }));
  return result(next, [], effects);
}

function onAttach(session, res, to, ctx) {
  const data = session.data;
  if (res.exam_set_id && data.exam_set_id && res.exam_set_id !== data.exam_set_id) return result(session, [], []);
  const left = Math.max(0, Number(data.attach_left || 0) - 1);
  const failed = Number(data.attach_failed || 0) + (res.ok ? 0 : 1);
  if (left > 0) return result({ ...session, data: { ...data, attach_left: left, attach_failed: failed } }, [], []);
  const next = { ...session, data: { ...data, pending: null, attach_left: 0, attach_failed: failed } };
  const quota = data.quota_remaining === undefined ? ctx.quota_remaining : data.quota_remaining;
  return result(next, [prepareMessage(to, next.data, quota, !!ctx.has_exam_grant, failed)], []);
}

function onConfirmSet(session, res, to) {
  const data = session.data;
  if (res.ok) return result(null, [mk(to, T.queued(Number(res.queue_position) || 0))], []);
  const reason = res.reason;
  const text = CONFIRM_FAIL_TEXTS[reason] || errorText('internal');
  const effects = reason === 'bad_state' || reason === 'not_owner' ? [] : [cancelEffect(data.exam_set_id, false)];
  return result(null, [mk(to, text)], effects);
}

/**
 * Feed the outcome of an effect back into the dialog.
 * @param {object|null} session
 * @param {{type: string, ok?: boolean}} res
 * @param {object} [ctx] { to, quota_remaining, has_exam_grant }
 */
function onEffectResult(session, res, ctx = {}) {
  if (!res || typeof res !== 'object') return result(session, [], []);
  const to = ctx.to || (session && session.data && session.data.to);

  if (res.type === 'cancel_exam') {
    if (!res.notify || !to) return result(session, [], []);
    return result(session, [mk(to, res.ok ? T.cancelExamOk : T.cancelExamNo)], []);
  }
  if (!session || !session.data || !to || !isExamSession(session)) return stray(session, res);

  const pending = session.data.pending;
  if (res.type === 'probe_source' && pending === 'probe_list') return onProbeList(session, res, to);
  if (res.type === 'extract_text' && pending === 'extract_list') return onExtractList(session, res, to);
  if (res.type === 'parse_list' && pending === 'parse') return onParseList(session, res, to);
  if (res.type === 'probe_source' && pending === 'probe_kb') return onProbeKb(session, res, to);
  if (res.type === 'create_exam_set' && pending === 'create_set') return onCreateSet(session, res, to, ctx);
  if (res.type === 'attach_source' && pending === 'attach') return onAttach(session, res, to, ctx);
  if (res.type === 'confirm_exam_set' && pending === 'confirm') return onConfirmSet(session, res, to);
  return stray(session, res);
}

// ------------------------------------------------------------ notifications

/**
 * Render an outbox notification into plain Russian text (no HTML, no URLs).
 * @param {'exam_ready'|'exam_failed'|'exam_expired'} kind
 * @param {object} [payload] { title, item_count, error_code, quota_remaining }
 * @returns {string}
 */
function renderExamNotification(kind, payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const title = p.title ? sanitizeText(p.title, 120) : '';
  const named = title ? ` «${title}»` : '';
  switch (kind) {
    case 'exam_ready': {
      const n = Number(p.item_count);
      const count = Number.isFinite(n) && n > 0 ? `: ${questionsWord(n)}` : '';
      let quota = '';
      if (p.quota_remaining === null) quota = ' Квота без ограничений.';
      else if (typeof p.quota_remaining === 'number') quota = ` Осталось лекций в квоте: ${Math.max(0, p.quota_remaining)}.`;
      return `Экзаменационный набор${named} готов${count}. Начать тренировку — нажмите «Экзамен» внизу.${quota}`;
    }
    case 'exam_failed':
      return `Не получилось подготовить экзаменационный набор${named}. ${errorText(p.error_code)} Квота не списана. Попробовать снова — нажмите «Экзамен» внизу.`;
    case 'exam_expired':
      return 'Заявка на экзаменационный набор ждала подтверждения слишком долго и закрыта. Квота не списана. Чтобы начать заново, нажмите «Экзамен» внизу.';
    default: {
      const err = new Error('unknown_notification_kind');
      err.code = 'unknown_notification_kind';
      throw err;
    }
  }
}

module.exports = {
  STEPS,
  PREFIX,
  BTN,
  T,
  ERROR_TEXTS,
  CONFIRM_FAIL_TEXTS,
  MAX_SOURCES,
  LIST_MAX_CHARS,
  step,
  onEffectResult,
  renderExamNotification,
  errorText,
  parseExamButton,
  isExamSession,
};
