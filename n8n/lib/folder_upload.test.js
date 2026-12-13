'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  FILE_CAP,
  classifyFolderLink,
  parseYandexListing,
  parseDriveListing,
  planFolder,
  composeLectureText,
  applyExtractedTexts,
  lectureTitleFromFile,
  docFileKey,
  summaryText,
  quotaLabel,
  chargedQuota,
  folderNameDate,
} = require('./folder_upload');

const FOLDER = 'https://disk.yandex.ru/d/FakeKey1';
const DRIVE = 'https://drive.google.com/drive/folders/FakeFolder1';

const YANDEX_LISTING = {
  type: 'dir',
  name: 'root',
  _embedded: {
    items: [
      {
        type: 'dir',
        name: '2026-01-02 demo',
        path: '/2026-01-02 demo',
        _embedded: {
          items: [
            { type: 'file', name: 'talk.mp3', path: '/2026-01-02 demo/talk.mp3', size: 2048, mime_type: 'audio/mpeg', media_type: 'audio' },
            { type: 'file', name: 'notes.pdf', path: '/2026-01-02 demo/notes.pdf', size: 4096, mime_type: 'application/pdf' },
          ],
        },
      },
      {
        type: 'dir',
        name: '2026-01-03 demo',
        path: '/2026-01-03 demo',
        _embedded: {
          items: [
            { type: 'file', name: 'clip.mp4', path: '/2026-01-03 demo/clip.mp4', size: 8192, mime_type: 'video/mp4' },
          ],
        },
      },
      { type: 'file', name: 'loose.mp3', path: '/loose.mp3', size: 1024, mime_type: 'audio/mpeg', media_type: 'audio' },
      {
        type: 'dir',
        name: '_hidden',
        path: '/_hidden',
        _embedded: { items: [{ type: 'file', name: 'skip.mp3', path: '/_hidden/skip.mp3', size: 10, mime_type: 'audio/mpeg' }] },
      },
      {
        type: 'dir',
        name: 'materials',
        path: '/materials',
        _embedded: { items: [{ type: 'file', name: 'extra.txt', path: '/materials/extra.txt', size: 100, mime_type: 'text/plain' }] },
      },
    ],
  },
};

const DRIVE_LISTING = {
  files: [
    {
      id: 'FakeFile001',
      name: 'talk.mp4',
      mimeType: 'video/mp4',
      size: '5000',
      folder_path: ['2026-02-01 demo'],
      videoMediaMetadata: { durationMillis: '90000' },
    },
    {
      id: 'FakeFile002',
      name: 'notes.docx',
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      size: '100',
      folder_path: ['2026-02-01 demo'],
    },
    {
      id: 'FakeFile003',
      name: 'root.mp3',
      mimeType: 'audio/mpeg',
      size: '300',
      folder_path: [],
    },
    {
      id: 'FakeFoldr01',
      name: '2026-02-01 demo',
      mimeType: 'application/vnd.google-apps.folder',
      folder_path: [],
    },
  ],
};

test('folder links: public drive folder and yandex /d/, not /i/ or a file', () => {
  const d = classifyFolderLink('https://drive.google.com/drive/folders/FakeFolder1?usp=sharing');
  assert.equal(d.provider, 'gdrive');
  assert.equal(d.canonical, DRIVE);
  assert.equal(d.folder_id, 'FakeFolder1');
  const y = classifyFolderLink('https://yadi.sk/d/FakeKey1?utm_source=x');
  assert.equal(y.provider, 'yandex');
  assert.equal(y.canonical, 'https://yadi.sk/d/FakeKey1');
  assert.equal(classifyFolderLink('https://disk.yandex.ru/i/FakeKey1'), null);
  assert.equal(classifyFolderLink('https://drive.google.com/file/d/FakeFile001/view'), null);
});

test('date mapping: YYYY-MM-DD prefix, invalid calendar and _prefix are not dates', () => {
  assert.equal(folderNameDate('2026-01-02 demo'), '2026-01-02');
  assert.equal(folderNameDate('2026-01-02'), '2026-01-02');
  assert.equal(folderNameDate('2026-13-40 nope'), null);
  assert.equal(folderNameDate('_2026-01-02 hidden'), null);
  assert.equal(folderNameDate('materials'), null);
});

test('parse yandex listing: dated subfolders, root file, skip _ and do not download', () => {
  const parsed = parseYandexListing(YANDEX_LISTING);
  assert.equal(parsed.error, null);
  assert.equal(parsed.overCap, false);
  const names = parsed.files.map((f) => f.name).sort();
  assert.deepEqual(names, ['clip.mp4', 'extra.txt', 'loose.mp3', 'notes.pdf', 'talk.mp3']);
  const talk = parsed.files.find((f) => f.name === 'talk.mp3');
  assert.equal(talk.folder_name, '2026-01-02 demo');
  assert.equal(talk.kind, 'audio');
  assert.equal(talk.yandex_path, '/2026-01-02 demo/talk.mp3');
  assert.equal(parsed.files.find((f) => f.name === 'loose.mp3').folder_name, '');
});

test('parse drive listing: duration from metadata, documents, root file', () => {
  const parsed = parseDriveListing(DRIVE_LISTING);
  assert.equal(parsed.files.length, 3);
  const video = parsed.files.find((f) => f.name === 'talk.mp4');
  assert.equal(video.kind, 'video');
  assert.equal(video.duration_sec, 90);
  assert.equal(video.folder_name, '2026-02-01 demo');
  assert.equal(video.drive_id, 'FakeFile001');
  assert.equal(parsed.files.find((f) => f.name === 'notes.docx').kind, 'docx');
});

test('closed yandex payload is not_public and does not echo a url', () => {
  const parsed = parseYandexListing({ error: 'DiskNotFoundError', message: 'DiskNotFoundError' });
  assert.equal(parsed.error, 'not_public');
  assert.equal(JSON.stringify(parsed).includes('http'), false);
});

test('plan: dated subfolder is one lecture, a root file is its own lecture, documents stay on the audio', () => {
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known: [] });
  assert.equal(plan.lectures.length, 3);
  const first = plan.lectures.find((l) => l.lecture_date === '2026-01-02');
  assert.equal(first.origin.folder_url, FOLDER);
  assert.equal(first.origin.folder_path, '2026-01-02 demo');
  assert.equal(first.primary.media_kind, 'audio');
  assert.equal(first.primary.yandex_path, '/2026-01-02 demo/talk.mp3');
  assert.ok(first.files.some((f) => f.kind === 'pdf'));
  assert.equal(plan.lectures.find((l) => l.group === 'root-file').title, 'loose');
  assert.equal(plan.undated_files, 1);
  assert.equal(plan.text_only, 0);
  assert.equal(plan.duration_known, false);
});

test('dedupe: existing lecture date skips the subfolder, same origin skips a file', () => {
  const known = [
    {
      course_id: '00000000-0000-0000-0000-0000000000aa',
      title: '2026-01-02 demo',
      lecture_date: '2026-01-02',
      origin_url: FOLDER,
      origin_path: '2026-01-02 demo',
      file_names: ['talk.mp3', 'notes.pdf'],
    },
    {
      course_id: '00000000-0000-0000-0000-0000000000aa',
      origin_url: FOLDER,
      origin_path: '',
      file_names: ['loose.mp3'],
      external_file_id: 'req:loose',
    },
  ];
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known });
  assert.equal(plan.skipped_lectures, 1);
  assert.ok(plan.skipped_files >= 1);
  assert.ok(!plan.lectures.some((l) => l.lecture_date === '2026-01-02'));
  assert.ok(!plan.lectures.some((l) => l.title === 'Файлы в корне'));
  assert.equal(plan.lectures.length, 1);
  assert.equal(plan.lectures[0].lecture_date, '2026-01-03');
});

test('drive file already loaded by id is skipped', () => {
  const plan = planFolder({
    provider: 'gdrive',
    folderUrl: DRIVE,
    listing: DRIVE_LISTING,
    known: [{ external_file_id: 'FakeFile001', course_id: 'c' }],
  });
  const dated = plan.lectures.find((l) => l.lecture_date === '2026-02-01');
  assert.equal(dated.mode, 'documents');
  assert.ok(dated.files.some((f) => f.kind === 'docx'));
  assert.ok(!dated.files.some((f) => f.name === 'talk.mp4'));
  assert.ok(plan.lectures.some((l) => l.mode === 'audio' && l.group === 'root-file'));
});

test('cap: more than 60 files is flagged and nothing is queued', () => {
  const items = [];
  for (let i = 0; i < FILE_CAP + 3; i += 1) {
    items.push({ type: 'file', name: `f${i}.mp3`, path: `/f${i}.mp3`, size: 10, mime_type: 'audio/mpeg' });
  }
  const plan = planFolder({
    provider: 'yandex',
    folderUrl: FOLDER,
    listing: { type: 'dir', _embedded: { items } },
    known: [],
  });
  assert.equal(plan.over_cap, true);
  assert.equal(plan.lectures.length, 0);
  assert.ok(plan.file_count > FILE_CAP);
});

test('duration is summed only when every media file has one, otherwise unknown', () => {
  const withDur = planFolder({ provider: 'gdrive', folderUrl: DRIVE, listing: DRIVE_LISTING, known: [] });
  assert.equal(withDur.duration_known, false);
  const only = {
    files: [
      { id: 'FakeFile001', name: 'a.mp4', mimeType: 'video/mp4', size: '10', folder_path: ['2026-03-01 a'], videoMediaMetadata: { durationMillis: '60000' } },
      { id: 'FakeFile002', name: 'b.mp3', mimeType: 'audio/mpeg', size: '10', folder_path: ['2026-03-01 a'], duration_ms: 30000 },
    ],
  };
  const plan = planFolder({ provider: 'gdrive', folderUrl: DRIVE, listing: only, known: [] });
  assert.equal(plan.duration_known, true);
  assert.equal(plan.duration_sec, 90);
});

test('quota label: unlimited only for null, number otherwise', () => {
  assert.equal(quotaLabel(null), 'Квота: без ограничений.');
  assert.equal(quotaLabel(2), 'Осталось лекций в квоте: 2.');
  assert.equal(quotaLabel(0), 'Осталось лекций в квоте: 0.');
  assert.equal(quotaLabel(undefined), '');
});

test('charged quota: new course uses personal workspace, existing course uses its own', () => {
  const courses = [
    { id: 'course-editor', title: 'Чужой', quota_remaining: null },
    { id: 'course-own', title: 'Свой', quota_remaining: 1 },
  ];
  const ctx = { courses, personal_quota_remaining: 2, quota_remaining: null };
  assert.equal(chargedQuota({ created_new_course: true, course_id: 'course-new', course_title: 'Новый' }, ctx), 2);
  assert.equal(chargedQuota({ course_id: 'course-editor', course_title: 'Чужой' }, ctx), null);
  assert.equal(chargedQuota({ course_id: 'course-own' }, ctx), 1);
  const cardNew = summaryText({ lectures: [{ queue: true }], types: {}, file_count: 1 }, chargedQuota({ created_new_course: true, course_title: 'Новый' }, ctx));
  assert.match(cardNew, /Спишется до 1 лекция/);
  assert.doesNotMatch(cardNew, /без ограничений/);
  const cardEditor = summaryText({ lectures: [{}], types: {}, file_count: 1 }, chargedQuota({ course_id: 'course-editor' }, ctx));
  assert.doesNotMatch(cardEditor, /Останется|без ограничений/i);
});

test('documents lecture: transcript is main, summary and slides are extra, order is stable', () => {
  const listing = {
    type: 'dir',
    _embedded: {
      items: [
        {
          type: 'dir',
          name: '2026-05-01 webinar',
          path: '/2026-05-01 webinar',
          _embedded: {
            items: [
              { type: 'file', name: 'notes.pdf', path: '/2026-05-01 webinar/notes.pdf', size: 100, mime_type: 'application/pdf' },
              { type: 'file', name: 'slides.pptx', path: '/2026-05-01 webinar/slides.pptx', size: 100, mime_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
              { type: 'file', name: 'саммари.txt', path: '/2026-05-01 webinar/саммари.txt', size: 50, mime_type: 'text/plain' },
              { type: 'file', name: 'вебинар расшифровка.txt', path: '/2026-05-01 webinar/вебинар расшифровка.txt', size: 4000, mime_type: 'text/plain' },
              { type: 'file', name: 'пересказ.md', path: '/2026-05-01 webinar/пересказ.md', size: 40, mime_type: 'text/markdown' },
            ],
          },
        },
      ],
    },
  };
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing, known: [] });
  assert.equal(plan.lectures.length, 1);
  assert.equal(plan.lectures[0].mode, 'documents');
  const card = summaryText(plan, 2);
  assert.match(card, /2026-05-01 webinar — документы/);
  assert.doesNotMatch(card, /\$|стоимост/i);
  assert.doesNotMatch(card, /не ставлю/);
  const folderPath = '2026-05-01 webinar';
  const body = 'А'.repeat(2500);
  const extracted = [
    { key: docFileKey(folderPath, 'notes.pdf'), ok: true, text: 'Слайды конспекта.' },
    { key: docFileKey(folderPath, 'slides.pptx'), ok: true, text: 'Страница презентации.' },
    { key: docFileKey(folderPath, 'саммари.txt'), ok: true, text: 'Короткий пересказ.' },
    { key: docFileKey(folderPath, 'вебинар расшифровка.txt'), ok: true, text: body },
    { key: docFileKey(folderPath, 'пересказ.md'), ok: true, text: 'Ещё пересказ.' },
  ];
  const composed = composeLectureText(
    plan.lectures[0].files.map((f) => ({ ...f, folder_path: folderPath })),
    extracted,
  );
  assert.ok(composed.text.startsWith(body));
  assert.ok(composed.text.indexOf('Дополнительно:') > composed.text.indexOf(body));
  assert.ok(composed.text.indexOf('notes.pdf') < composed.text.indexOf('slides.pptx'));
  assert.ok(composed.text.indexOf('Страница презентации.') > composed.text.indexOf('Дополнительно:'));
  assert.ok(composed.text.indexOf('Короткий пересказ.') > composed.text.indexOf('Дополнительно:'));
  assert.equal(composed.too_short, false);
  const applied = applyExtractedTexts(plan.lectures, extracted);
  assert.equal(applied.lectures[0].primary.media_kind, 'text');
  assert.equal(applied.lectures[0].primary.source_kind, 'text');
  assert.ok(!applied.lectures[0].files.some((f) => f.url || f.text));
});

test('documents without a transcript use the documents in name order and truncate', () => {
  const files = [
    { name: 'b.pdf', role: 'document', folder_path: 'd', text: '' },
    { name: 'a.pptx', role: 'document', folder_path: 'd', text: '' },
  ];
  const extracted = [
    { key: docFileKey('d', 'b.pdf'), ok: true, text: 'Б'.repeat(2000) },
    { key: docFileKey('d', 'a.pptx'), ok: true, text: 'А'.repeat(2000) },
  ];
  const composed = composeLectureText(files, extracted);
  assert.ok(composed.text.startsWith('А'.repeat(2000)));
  assert.ok(composed.text.indexOf('Б'.repeat(20)) > 0);
  const huge = composeLectureText(
    [{ name: 'a.txt', role: 'transcript', folder_path: 'd' }],
    [{ key: docFileKey('d', 'a.txt'), ok: true, text: 'Я'.repeat(260000) }],
  );
  assert.equal(huge.truncated, true);
  assert.ok(huge.chars <= 250000);
  assert.match(huge.text, /обрезан по лимиту 250000/);
});

test('summary card has no urls and names the cap', () => {
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known: [] });
  const text = summaryText(plan, 2);
  assert.match(text, /→ до 3 лекции/);
  assert.doesNotMatch(text, /Пропущено/);
  assert.doesNotMatch(text, /Длительность/);
  assert.match(text, /Квоты хватит на 2/);
  assert.doesNotMatch(text, /https?:\/\//);
  assert.doesNotMatch(text, /FakeKey1/);
  const capped = planFolder({
    provider: 'yandex',
    folderUrl: FOLDER,
    listing: {
      type: 'dir',
      _embedded: {
        items: Array.from({ length: 61 }, (_, i) => ({ type: 'file', name: `f${i}.mp3`, path: `/f${i}.mp3`, size: 10, mime_type: 'audio/mpeg' })),
      },
    },
    known: [],
  });
  assert.match(summaryText(capped, null), /не больше 60/);
  assert.doesNotMatch(summaryText(capped, null), /без ограничений|\$/);
});

test('folder card: short friendly text, no prices or limits, correct plurals', () => {
  const listing = {
    type: 'dir',
    name: 'Тест папка',
    _embedded: { items: [{ type: 'file', name: 'Расшифровка.pdf', path: '/Расшифровка.pdf', size: 18543, mime_type: 'application/pdf' }] },
  };
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing, known: [] });
  const card = summaryText(plan, null);
  assert.equal(card, [
    '📁 Папка «Тест папка»',
    '1 файл (PDF, 18 КБ) → до 1 лекция',
    '• Расшифровка — документы',
    'Спишется до 1 лекция, только если обработка пройдёт успешно.',
    'Нажмите «Загрузить», чтобы начать.',
  ].join('\n'));
  assert.doesNotMatch(card, /\$|потолок|Длительность|Пропущено|Останется/);
  const limited = summaryText(plan, 3);
  assert.match(limited, /Спишется до 1 лекция/);
  assert.doesNotMatch(card, /\bла\b|вспомнил/i);
});

test('main text is the longest document; a short file named расшифровка does not win', () => {
  const files = [
    { name: 'Расшифровка.pdf', folder_path: '2026-06-01 topic', role: 'document' },
    { name: 'lecture.pdf', folder_path: '2026-06-01 topic', role: 'document' },
  ];
  const extracted = [
    { key: docFileKey('2026-06-01 topic', 'Расшифровка.pdf'), ok: true, text: 'К'.repeat(1352) },
    { key: docFileKey('2026-06-01 topic', 'lecture.pdf'), ok: true, text: 'Д'.repeat(49130) },
  ];
  const composed = composeLectureText(files, extracted);
  assert.equal(composed.main_name, 'lecture.pdf');
  assert.ok(composed.text.startsWith('Д'));
  assert.ok(composed.text.includes('Дополнительно:'));
});

test('transcript name wins only when lengths are within 30 percent', () => {
  const files = [
    { name: 'notes.pdf', folder_path: 'd' },
    { name: 'talk расшифровка.txt', folder_path: 'd' },
  ];
  const close = composeLectureText(files, [
    { key: docFileKey('d', 'notes.pdf'), ok: true, text: 'Н'.repeat(10000) },
    { key: docFileKey('d', 'talk расшифровка.txt'), ok: true, text: 'Р'.repeat(8000) },
  ]);
  assert.equal(close.main_name, 'talk расшифровка.txt');
  const far = composeLectureText(files, [
    { key: docFileKey('d', 'notes.pdf'), ok: true, text: 'Н'.repeat(10000) },
    { key: docFileKey('d', 'talk расшифровка.txt'), ok: true, text: 'Р'.repeat(6000) },
  ]);
  assert.equal(far.main_name, 'notes.pdf');
});

test('summary is never the main text even when it is the longest', () => {
  const files = [
    { name: 'саммари.txt', folder_path: 'd' },
    { name: 'notes.pdf', folder_path: 'd' },
  ];
  const composed = composeLectureText(files, [
    { key: docFileKey('d', 'саммари.txt'), ok: true, text: 'С'.repeat(20000) },
    { key: docFileKey('d', 'notes.pdf'), ok: true, text: 'Н'.repeat(3000) },
  ]);
  assert.equal(composed.main_name, 'notes.pdf');
});

test('root PDFs become separate lectures; a shared date prefix is one lecture; copies are dropped', () => {
  const listing = {
    type: 'dir',
    _embedded: {
      items: [
        { type: 'file', name: '03. First topic.pdf', path: '/03. First topic.pdf', size: 1000, mime_type: 'application/pdf' },
        { type: 'file', name: '04. Second topic.pdf', path: '/04. Second topic.pdf', size: 1000, mime_type: 'application/pdf' },
        { type: 'file', name: '03. First topic (1).pdf', path: '/copy.pdf', size: 1000, mime_type: 'application/pdf' },
        { type: 'file', name: '2026-12-10_notes.txt', path: '/n.txt', size: 100, mime_type: 'text/plain' },
        { type: 'file', name: '2026-12-10_саммари.txt', path: '/s.txt', size: 80, mime_type: 'text/plain' },
      ],
    },
  };
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing, known: [] });
  const titles = plan.lectures.map((l) => l.title).sort();
  assert.deepEqual(titles, ['2026-12-10', 'First topic', 'Second topic']);
  assert.equal(plan.lectures.find((l) => l.title === '2026-12-10').group, 'root-date');
  assert.equal(plan.lectures.find((l) => l.title === 'First topic').group, 'root-file');
  assert.equal(plan.skipped_files, 1);
  const card = summaryText(plan, null);
  assert.match(card, /до 3 лекции/);
  assert.match(card, /В корне до 3 лекции/);
  assert.doesNotMatch(card, /Файлы в корне/);
});

test('plan works when the URL class is missing', () => {
  const RealURL = global.URL;
  global.URL = undefined;
  try {
    const link = classifyFolderLink('https://disk.yandex.ru/d/FakeKey1');
    assert.equal(link.provider, 'yandex');
    const drive = classifyFolderLink('https://drive.google.com/drive/folders/FakeFolder1');
    assert.equal(drive.provider, 'gdrive');
    const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known: [] });
    assert.ok(plan.lectures.length >= 1);
    assert.equal(plan.error, null);
    assert.doesNotMatch(summaryText(plan, null), /Файлы в корне|\$/);
  } finally {
    global.URL = RealURL;
  }
});

test('a root file already stored under its own name is not queued again', () => {
  const listing = {
    type: 'dir',
    _embedded: { items: [{ type: 'file', name: '03. First topic.pdf', path: '/03. First topic.pdf', size: 1000, mime_type: 'application/pdf' }] },
  };
  const plan = planFolder({
    provider: 'yandex',
    folderUrl: FOLDER,
    listing,
    known: [{ origin_url: FOLDER, origin_path: '03. First topic.pdf', file_names: ['03. First topic.pdf'] }],
  });
  assert.equal(plan.lectures.length, 0);
  assert.ok(plan.skipped_files >= 1);
});

test('a summary by itself is not a lecture, and the same extracted text is one lecture', () => {
  const listing = {
    type: 'dir',
    _embedded: { items: [{ type: 'file', name: 'саммари.txt', path: '/s.txt', size: 100, mime_type: 'text/plain' }] },
  };
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing, known: [] });
  assert.equal(plan.lectures.length, 0);
  assert.equal(plan.skipped_summary, 1);
  assert.match(summaryText(plan, null), /Саммари и пересказ отдельно лекцией не становятся/);
  const text = 'Т'.repeat(3000);
  const applied = applyExtractedTexts([
    { mode: 'documents', group: 'root-file', title: 'A', origin: { folder_path: 'a.pdf' }, files: [{ name: 'a.pdf', kind: 'pdf', role: 'document' }] },
    { mode: 'documents', group: 'root-file', title: 'B', origin: { folder_path: 'b.pdf' }, files: [{ name: 'b.pdf', kind: 'pdf', role: 'document' }] },
  ], [
    { key: docFileKey('a.pdf', 'a.pdf'), ok: true, text },
    { key: docFileKey('b.pdf', 'b.pdf'), ok: true, text },
  ]);
  assert.equal(applied.lectures.length, 1);
  assert.equal(applied.lectures[0].title, 'a');
  assert.deepEqual(applied.dup_names, ['b']);
});

test('lecture title keeps the date in a single file name and drops numbering', () => {
  assert.equal(lectureTitleFromFile('03. First topic (1).pdf'), 'First topic');
  assert.equal(lectureTitleFromFile('2026-12-10_notes.txt'), '2026-12-10 notes');
});

test('quota keeps the first lectures and reports the rest', () => {
  const { limitByQuota, folderDoneText } = require('./folder_upload');
  const lectures = [
    { title: 'A', group: 'subfolder' },
    { title: 'B', group: 'root-file' },
    { title: 'C', group: 'root-file' },
  ];
  const limited = limitByQuota(lectures, 1);
  assert.deepEqual(limited.take.map((l) => l.title), ['A']);
  assert.equal(limited.left.length, 2);
  const text = folderDoneText({
    created: [{ title: 'A', several: true, main_name: 'notes.pdf' }],
    short: ['tiny.pdf'],
    left: limited.left,
  });
  assert.match(text, /Создано лекций: 1/);
  assert.match(text, /Основной текст: notes.pdf/);
  assert.match(text, /слишком мало текста — tiny.pdf/);
  assert.match(text, /Не вошло в квоту: B, C/);
  assert.doesNotMatch(text, /\$/);
});
