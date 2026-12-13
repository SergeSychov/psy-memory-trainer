'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  FILE_CAP,
  classifyFolderLink,
  parseYandexListing,
  parseDriveListing,
  planFolder,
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

test('plan: dated subfolder is one lecture, root files are one lecture, documents stay on it', () => {
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known: [] });
  assert.equal(plan.lectures.length, 3);
  const first = plan.lectures.find((l) => l.lecture_date === '2026-01-02');
  assert.equal(first.origin.folder_url, FOLDER);
  assert.equal(first.origin.folder_path, '2026-01-02 demo');
  assert.equal(first.primary.media_kind, 'audio');
  assert.equal(first.primary.yandex_path, '/2026-01-02 demo/talk.mp3');
  assert.ok(first.files.some((f) => f.kind === 'pdf'));
  assert.equal(plan.lectures.find((l) => l.title === 'Файлы в корне').lecture_date, null);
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
  assert.equal(dated, undefined);
  assert.equal(plan.text_only, 1);
  assert.ok(plan.lectures.some((l) => l.title === 'Файлы в корне'));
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
  assert.match(cardNew, /Осталось лекций в квоте: 2/);
  assert.doesNotMatch(cardNew, /без ограничений/);
  const cardEditor = summaryText({ lectures: [{}], types: {}, file_count: 1 }, chargedQuota({ course_id: 'course-editor' }, ctx));
  assert.match(cardEditor, /Квота: без ограничений/);
});

test('summary card has no urls and names the cap', () => {
  const plan = planFolder({ provider: 'yandex', folderUrl: FOLDER, listing: YANDEX_LISTING, known: [] });
  const text = summaryText(plan, 2);
  assert.match(text, /Лекций будет: 3/);
  assert.match(text, /Пропущено \(уже есть\): 0/);
  assert.match(text, /Длительность аудио и видео: неизвестно/);
  assert.match(text, /Осталось лекций в квоте: 2/);
  assert.match(text, /Оценка списания: 3/);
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
  assert.match(summaryText(capped, null), /без ограничений/);
});
