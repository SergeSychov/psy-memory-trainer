'use strict';

/**
 * Bulk course loader, SQL text builders (pure: strings in, string out; nothing is executed here).
 *
 * Every script is ONE transaction with \set ON_ERROR_STOP on. It carries real content, so the generated
 * files stay outside git and are meant for `psql` on the VPS only. Keys never appear in them.
 *
 *   buildLoadSql(plan)      course + first exam set + the knowledge base (chunks with embeddings) + jobs
 *   buildNextSetSql(plan,k) one more exam set with its own knowledge base (COPY, embeddings already computed)
 *   buildShareSql(plan)     course membership + ready copies of all sets for a student (psql var :student_id)
 *   buildRollbackSql(plan)  deletes everything the plan created (by canonical marker), keeps llm_usage rows
 *   buildStatusSql(plan)    read-only progress query
 *
 * plan = { planId, courseTitle, setCapUsd, docs:[{name,title}], sets:[{k,title,kb?,questions:[{ordinal,text}]}],
 *          kbs?: { name: { chunks:[{src_idx,ordinal,text,h,embedding?}] } }   (one knowledge base per set)
 *          chunks?: [...]                                                     (older one-KB plans) }
 */


const ORIGIN_KEYS = ['folder_url', 'folder_path', 'local_path', 'note'];

/** keep only known non-empty string fields of an origin description; null if nothing usable */
function normalizeOrigin(o) {
  if (!o || typeof o !== 'object') return null;
  const out = {};
  for (const k of ORIGIN_KEYS) {
    if (typeof o[k] === 'string' && o[k].trim()) out[k] = o[k].trim();
  }
  return Object.keys(out).length ? out : null;
}

const MARK = (planId, k) => `bulk:${planId}:${k}`;

function q(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

function jsonLit(v) {
  return q(JSON.stringify(v)) + '::jsonb';
}

function copyEscape(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\t/g, '\\t').replace(/\n/g, '\\n').replace(/\r/g, '\\r');
}

function embLit(e) {
  return '{' + e.map((x) => Number(Number(x).toPrecision(7))).join(',') + '}';
}

function guardAdmin() {
  return `  SELECT u.id INTO v_admin FROM psy.users u WHERE u.is_system_admin;
  IF (SELECT count(*) FROM psy.users WHERE is_system_admin) <> 1 OR v_admin IS NULL THEN RAISE EXCEPTION 'admin_count'; END IF;
  SELECT w.id INTO v_ws FROM psy.workspaces w WHERE w.owner_user_id = v_admin;
  IF v_ws IS NULL THEN RAISE EXCEPTION 'admin_workspace'; END IF;`;
}

/** parse/embed are done by the loader (chunks + embeddings are already in place), generate/review/detail stay with psy_12 */
function markPrepared(setVar) {
  return `  UPDATE psy.exam_jobs j
     SET status = 'done', attempts = 1, started_at = now(), finished_at = now(),
         payload = j.payload || jsonb_build_object('bulk_prepared', true)
   WHERE j.exam_set_id = ${setVar} AND j.step IN ('parse', 'embed') AND j.status = 'queued';
  IF (SELECT count(*) FROM psy.exam_jobs j WHERE j.exam_set_id = ${setVar} AND j.step IN ('parse','embed') AND j.status = 'done') <> 2 THEN
    RAISE EXCEPTION 'jobs_not_marked';
  END IF;`;
}

function createAndConfirm(plan, set, setVar) {
  return `  SELECT * INTO r FROM psy.create_exam_set(
    v_admin, 'telegram', v_course, 'bulk_load',
    ${jsonLit({ canonical: MARK(plan.planId, set.k), bulk: true, plan: plan.planId, k: set.k })},
    ${jsonLit(set.questions)}, ${q(set.title)});
  IF NOT r.ok THEN RAISE EXCEPTION 'create_exam_set:%', r.reason; END IF;
  ${setVar} := r.exam_set_id;
  SELECT * INTO r FROM psy.confirm_exam_set(${setVar}, v_admin, 5, 0.8, ${Number(plan.setCapUsd)});
  IF NOT r.ok THEN RAISE EXCEPTION 'confirm_exam_set:%', r.reason; END IF;
${markPrepared(setVar)}`;
}

/** chunks of one set: its own knowledge base (plan.kbs[set.kb]) or, for a one-KB plan, plan.chunks */
function setChunks(plan, set) {
  if (plan.kbs) {
    const kb = plan.kbs[set.kb];
    if (!kb) throw new Error(`set ${set.k}: unknown knowledge base ${set.kb}`);
    return kb.chunks;
  }
  return plan.chunks;
}

function copyBlock(chunks) {
  const missing = chunks.filter((c) => !Array.isArray(c.embedding)).length;
  if (missing) throw new Error(`chunks without embedding: ${missing}`);
  const rows = chunks.map((c) => [c.src_idx, c.ordinal, copyEscape(c.text), embLit(c.embedding)].join('\t')).join('\n');
  return `CREATE TEMP TABLE bulk_stage (src_idx int, ordinal int, text text, embedding float4[]) ON COMMIT DROP;
COPY bulk_stage (src_idx, ordinal, text, embedding) FROM STDIN;
${rows}
\\.`;
}

/** sources + chunks of one set from bulk_stage; only documents that have chunks in this set */
function sourcesAndChunks(plan, chunks) {
  const used = [...new Set(chunks.map((c) => c.src_idx))].sort((a, b) => a - b);
  const defs = used.map((i) => ({ idx: i, title: plan.docs[i].title || plan.docs[i].name }));
  // source origin (2026-12-13): where the files came from, stored in ref.origin (DB only, never in git).
  // plan.origin = { folder_url?, folder_path?, local_path?, note? }; absent -> ref stays {name, bulk} as before.
  const origin = normalizeOrigin(plan.origin);
  const refExpr = origin
    ? `jsonb_build_object('name', d.title, 'bulk', true, 'origin', ${jsonLit(origin)})`
    : `jsonb_build_object('name', d.title, 'bulk', true)`;
  return `  FOR d IN SELECT (e.v ->> 'idx')::int AS idx, e.v ->> 'title' AS title
           FROM jsonb_array_elements(${jsonLit(defs)}) AS e(v)
           ORDER BY 1
  LOOP
    INSERT INTO psy.exam_sources (exam_set_id, course_id, kind, ref)
    VALUES (v_set, v_course, 'extra_file', ${refExpr})
    RETURNING id INTO v_src;
    INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text, embedding)
    SELECT v_set, v_src, s.ordinal, s.text, s.embedding FROM bulk_stage s WHERE s.src_idx = d.idx;
  END LOOP;

  SELECT count(*) INTO n FROM psy.exam_chunks c WHERE c.exam_set_id = v_set;
  IF n <> ${chunks.length} THEN RAISE EXCEPTION 'chunk_count_mismatch %', n; END IF;`;
}

function buildLoadSql(plan) {
  const first = plan.sets[0];
  const chunks = setChunks(plan, first);
  return `\\set ON_ERROR_STOP on
BEGIN;

${copyBlock(chunks)}

DO $do$
DECLARE
  v_admin uuid; v_ws uuid; v_course uuid; v_set uuid; v_src uuid; r record; d record; n int;
BEGIN
${guardAdmin()}
  IF EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.source ->> 'canonical' LIKE ${q(MARK(plan.planId, '%'))}) THEN
    RAISE EXCEPTION 'plan_already_loaded';
  END IF;
  IF EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.user_id = v_admin AND x.status IN ('preparing', 'collecting')) THEN
    RAISE EXCEPTION 'owner_busy';
  END IF;

  INSERT INTO psy.courses (user_id, workspace_id, title) VALUES (v_admin, v_ws, ${q(plan.courseTitle)}) RETURNING id INTO v_course;

${createAndConfirm(plan, first, 'v_set')}

${sourcesAndChunks(plan, chunks)}
  RAISE NOTICE 'loaded: course %, set 1 %, chunks %', v_course, v_set, n;
END
$do$;

COMMIT;
${buildStatusSql(plan)}
`;
}

/** one more set (k >= 2) in the same course, with its own knowledge base; only when no other set of the owner is preparing */
function buildNextSetSql(plan, k) {
  const set = plan.sets.find((s) => s.k === k);
  if (!set || k === 1) throw new Error('next set must be 2..N');
  const chunks = setChunks(plan, set);
  return `\\set ON_ERROR_STOP on
BEGIN;

${copyBlock(chunks)}

DO $do$
DECLARE
  v_admin uuid; v_ws uuid; v_course uuid; v_first uuid; v_set uuid; v_src uuid; r record; d record; n int;
BEGIN
${guardAdmin()}
  SELECT x.id, x.course_id INTO v_first, v_course FROM psy.exam_sets x
   WHERE x.source ->> 'canonical' = ${q(MARK(plan.planId, 1))} AND x.user_id = v_admin;
  IF v_first IS NULL THEN RAISE EXCEPTION 'first_set_missing'; END IF;
  IF EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.source ->> 'canonical' = ${q(MARK(plan.planId, k))}) THEN
    RAISE EXCEPTION 'set_already_exists';
  END IF;
  IF EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.user_id = v_admin AND x.status IN ('preparing', 'collecting')) THEN
    RAISE EXCEPTION 'owner_busy';
  END IF;

${createAndConfirm(plan, set, 'v_set')}

${sourcesAndChunks(plan, chunks)}
  RAISE NOTICE 'set % created: %, chunks %', ${k}, v_set, n;
END
$do$;
COMMIT;
${buildStatusSql(plan)}
`;
}

function buildShareSql(plan) {
  return `\\set ON_ERROR_STOP on
-- usage: psql -v student_id=<uuid of the student's psy.users row> -f share.sql
BEGIN;
SELECT set_config('bulk.student_id', :'student_id', true);
DO $do$
DECLARE
  v_admin uuid; v_ws uuid; v_course uuid; v_student uuid; v_sws uuid; v_new uuid; s record; n int := 0; total int;
BEGIN
${guardAdmin()}
  v_student := current_setting('bulk.student_id')::uuid;
  IF v_student = v_admin THEN RAISE EXCEPTION 'student_is_admin'; END IF;
  SELECT w.id INTO v_sws FROM psy.workspaces w WHERE w.owner_user_id = v_student;
  IF v_sws IS NULL THEN RAISE EXCEPTION 'student_workspace'; END IF;

  SELECT count(*) INTO total FROM psy.exam_sets x
   WHERE x.user_id = v_admin AND x.source ->> 'canonical' LIKE ${q(MARK(plan.planId, '%'))};
  IF total <> ${plan.sets.length} THEN RAISE EXCEPTION 'sets_missing % of ${plan.sets.length}', total; END IF;
  IF EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.user_id = v_admin AND x.source ->> 'canonical' LIKE ${q(MARK(plan.planId, '%'))} AND x.status <> 'ready') THEN
    RAISE EXCEPTION 'sets_not_ready';
  END IF;
  SELECT x.course_id INTO v_course FROM psy.exam_sets x WHERE x.source ->> 'canonical' = ${q(MARK(plan.planId, 1))};

  -- the student sees the course the same way as the existing courses: course_members
  INSERT INTO psy.course_members (course_id, user_id, role) VALUES (v_course, v_student, 'student') ON CONFLICT DO NOTHING;

  FOR s IN SELECT x.* FROM psy.exam_sets x
            WHERE x.user_id = v_admin AND x.source ->> 'canonical' LIKE ${q(MARK(plan.planId, '%'))}
              AND NOT EXISTS (SELECT 1 FROM psy.exam_sets y WHERE y.user_id = v_student AND y.source ->> 'canonical' = x.source ->> 'canonical')
            ORDER BY x.source ->> 'canonical'
  LOOP
    INSERT INTO psy.exam_sets (user_id, workspace_id, course_id, channel, status, source_kind, source, source_hash,
                               title, item_count, quota_charged, estimated_cost_usd, actual_cost_usd, confirmed_at, finished_at)
    VALUES (v_student, v_sws, s.course_id, 'telegram', 'ready', s.source_kind, s.source, s.source_hash,
            s.title, s.item_count, false, s.estimated_cost_usd, 0, now(), now())
    RETURNING id INTO v_new;

    INSERT INTO psy.exam_items (exam_set_id, ordinal, question_text, etalon, bullets, choice_a, choice_b, choice_c, choice_d,
                                answer_key, explanation_simple, why_wrong, coverage, generated_at, review_status, review_prompt_version,
                                reviewed_at, manual_lock, gen_flags, source_fragments, detail_text, detail_status, detail_prompt_version,
                                detail_cost_usd, detail_generated_at)
    SELECT v_new, i.ordinal, i.question_text, i.etalon, i.bullets, i.choice_a, i.choice_b, i.choice_c, i.choice_d,
           i.answer_key, i.explanation_simple, i.why_wrong, i.coverage, i.generated_at, i.review_status, i.review_prompt_version,
           i.reviewed_at, i.manual_lock, i.gen_flags, i.source_fragments,
           CASE WHEN i.detail_status = 'ready' THEN i.detail_text END,
           CASE WHEN i.detail_status = 'ready' THEN 'ready' ELSE 'none' END,
           CASE WHEN i.detail_status = 'ready' THEN i.detail_prompt_version END,
           CASE WHEN i.detail_status = 'ready' THEN i.detail_cost_usd END,
           CASE WHEN i.detail_status = 'ready' THEN i.detail_generated_at END
    FROM psy.exam_items i WHERE i.exam_set_id = s.id;

    CREATE TEMP TABLE IF NOT EXISTS bulk_share_map (old_id uuid, new_id uuid) ON COMMIT DROP;
    TRUNCATE bulk_share_map;
    WITH ins AS (
      INSERT INTO psy.exam_sources (exam_set_id, course_id, kind, ref)
      SELECT v_new, e.course_id, e.kind, e.ref FROM psy.exam_sources e WHERE e.exam_set_id = s.id
      RETURNING id, ref
    )
    INSERT INTO bulk_share_map SELECT o.id, i.id FROM psy.exam_sources o JOIN ins i ON i.ref IS NOT DISTINCT FROM o.ref WHERE o.exam_set_id = s.id;
    IF (SELECT count(*) FROM bulk_share_map) <> (SELECT count(*) FROM psy.exam_sources WHERE exam_set_id = s.id) THEN RAISE EXCEPTION 'source_map_mismatch'; END IF;

    INSERT INTO psy.exam_chunks (exam_set_id, source_id, ordinal, text, embedding)
    SELECT v_new, m.new_id, c.ordinal, c.text, c.embedding
    FROM psy.exam_chunks c JOIN bulk_share_map m ON m.old_id = c.source_id WHERE c.exam_set_id = s.id;
    n := n + 1;
  END LOOP;
  RAISE NOTICE 'shared sets: %', n;
END
$do$;
COMMIT;
`;
}

function buildRollbackSql(plan) {
  const like = q(MARK(plan.planId, '%'));
  return `\\set ON_ERROR_STOP on
-- Deletes everything created for this plan (all copies too). llm_usage rows stay (their exam_set_id becomes NULL).
BEGIN;
DO $do$
DECLARE v_course uuid;
BEGIN
  SELECT x.course_id INTO v_course FROM psy.exam_sets x WHERE x.source ->> 'canonical' = ${q(MARK(plan.planId, 1))} AND x.course_id IN (SELECT id FROM psy.courses WHERE title = ${q(plan.courseTitle)}) LIMIT 1;
  DELETE FROM psy.quota_ledger l WHERE l.exam_set_id IN (SELECT x.id FROM psy.exam_sets x WHERE x.source ->> 'canonical' LIKE ${like});
  DELETE FROM psy.exam_sets x WHERE x.source ->> 'canonical' LIKE ${like};
  IF v_course IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM psy.exam_sets x WHERE x.course_id = v_course)
     AND NOT EXISTS (SELECT 1 FROM psy.lectures l WHERE l.course_id = v_course) THEN
    DELETE FROM psy.quota_grants g WHERE g.course_id = v_course;
    DELETE FROM psy.course_members m WHERE m.course_id = v_course;
    DELETE FROM psy.courses c WHERE c.id = v_course;
  END IF;
END
$do$;
COMMIT;
`;
}

function buildStatusSql(plan) {
  return `SELECT x.source ->> 'k' AS k, left(x.id::text, 8) AS set_id, left(x.user_id::text, 8) AS owner, x.status, x.item_count,
       (SELECT count(*) FROM psy.exam_chunks c WHERE c.exam_set_id = x.id) AS chunks,
       (SELECT count(*) FROM psy.exam_items i WHERE i.exam_set_id = x.id AND i.etalon IS NOT NULL) AS with_etalon,
       (SELECT count(*) FROM psy.exam_items i WHERE i.exam_set_id = x.id AND i.review_status IN ('ok','fixed','own_words','legacy')) AS reviewed,
       (SELECT count(*) FROM psy.exam_items i WHERE i.exam_set_id = x.id AND i.detail_status = 'ready') AS detail_ready,
       COALESCE((SELECT round(sum(u.cost_usd)::numeric, 4) FROM psy.llm_usage u WHERE u.exam_set_id = x.id), 0) AS cost_usd
FROM psy.exam_sets x WHERE x.source ->> 'canonical' LIKE ${q(MARK(plan.planId, '%'))}
ORDER BY x.user_id, x.source ->> 'k';`;
}

module.exports = { MARK, setChunks, buildLoadSql, buildNextSetSql, buildShareSql, buildRollbackSql, buildStatusSql, copyEscape, embLit, q };
