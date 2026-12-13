// Integration test for audited single-user streak overrides, against the real
// database, using ONE DISPOSABLE account (account_status 'pending' — never in
// HQ lists or the program-wide reconcile) that is fully deleted in `after`.
// It runs the real CLI (scripts/applyStreakOverride.mjs) exactly as an admin would.
//
//   npm run test:integration
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { query, pool } from '../../src/db.js';
import { reconcileUser, resolveStreakState } from '../../src/services/streakService.js';

// Mirrors the real December pattern: Dec 1–10 submitted (shield earned on the 7th required day, Dec 8),
// Fri Dec 11 missed (shield used), Sat Dec 12 missed with no shield (reset at Sunday noon).
const DATES = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10'];
const NOW = new Date('2026-12-13T21:00:00Z'); // Sun Dec 13, 1:00 PM PST — after Saturday's deadline
let userId, staffId;

const state = async () => {
  const { rows: [u] } = await query('select streak_count, streak_shields, streak_last_date::text as d from users where id = $1', [userId]);
  const { rows: ev } = await query(`select event_type, event_date::text as date, voided_at is not null as voided from streak_shield_events where user_id = $1 order by event_date, event_type`, [userId]);
  const { rows: [c] } = await query(`select count(*)::int as n from streak_admin_corrections where user_id = $1`, [userId]);
  return { streak: u.streak_count, shields: u.streak_shields, lastDate: u.d, events: ev, corrections: c.n };
};
const runCli = (extra = []) => JSON.parse('[' + execFileSync('node', ['scripts/applyStreakOverride.mjs', '--user', userId, '--expect-name', 'QA StreakOverride', '--date', '2026-12-12', '--streak', '10',
  '--applied-by', staffId, '--reason', 'integration test restore', ...extra], { encoding: 'utf8' }).trim().replace(/\}\s*\{/g, '},{') + ']');

before(async () => {
  const { rows } = await query(`insert into users (email, password_hash, first_name, last_name, birthday, app_role, account_status)
    values ($1, 'x', 'QA', 'StreakOverride', '2000-01-01', 'intern', 'pending') returning id`, [`qa-streak-override-${Date.now()}@example.com`]);
  userId = rows[0].id;
  staffId = (await query(`select id from users where system_role in ('staff','admin','super_admin') and account_status = 'approved' order by created_at limit 1`)).rows[0].id;
  for (const d of DATES) await query(`insert into daily_scores (user_id, date, display_name, earned_way, best_self, ceo_mindset, grit, happiness, sleep, total_score, points)
    values ($1, $2, 'QA', true, 8, 8, 8, 8, 8, 40, 40)`, [userId, d]);
});

after(async () => {
  for (const t of ['streak_shield_events', 'streak_admin_corrections', 'daily_scores']) await query(`delete from ${t} where user_id = $1`, [userId]);
  await query('delete from users where id = $1', [userId]);
  assert.equal((await query(`select count(*)::int n from users where email like 'qa-streak-override-%'`)).rows[0].n, 0);
  await pool.end();
});

test('before the override: shield used Dec 11, reset Dec 12 → stored 0/0', async () => {
  await reconcileUser(userId, { now: NOW });
  const s = await state();
  assert.deepEqual([s.streak, s.shields], [0, 0]);
  assert.deepEqual(s.events.map((e) => [e.event_type, e.date, e.voided]), [['earned', '2026-12-08', false], ['consumed', '2026-12-11', false]]);
});

test('dry run writes nothing', async () => {
  const before = await state();
  const [plan] = runCli();
  assert.equal(plan.mode, 'DRY-RUN');
  assert.deepEqual(await state(), before);
});

test('apply: stored streak is re-derived to the override value; shields and ledger untouched; one audit row', async () => {
  const out = runCli(['--apply']);
  assert.ok(out[0].inserted?.id);
  assert.equal(out[1].reconcile.after.streak, 10);
  assert.equal(out[1].reconcile.anomaly, null);
  assert.deepEqual(out[1].reconcile.voidedEvents, []);
  const s = await state();
  assert.deepEqual([s.streak, s.shields, s.lastDate, s.corrections], [10, 0, '2026-12-12', 1]);
  assert.deepEqual(s.events.map((e) => [e.event_type, e.date, e.voided]), [['earned', '2026-12-08', false], ['consumed', '2026-12-11', false]]);
  const { rows: [c] } = await query(`select pre_correction_streak, corrected_streak, correction_date::text d, reason, applied_by from streak_admin_corrections where user_id = $1`, [userId]);
  assert.deepEqual([c.pre_correction_streak, c.corrected_streak, c.d, c.applied_by], [0, 10, '2026-12-12', staffId]);
  assert.ok(c.reason.startsWith('[replay-override] '));
});

test('re-running the correction is harmless (no second audit row, nothing changes)', async () => {
  const before = await state();
  const out = runCli(['--apply']);
  assert.equal(out[0].alreadyRecorded, true);
  assert.equal(out[0].inserted, undefined);
  assert.equal(out[1].reconcile.changed, false);
  assert.deepEqual(await state(), before);
});

test('two normal reconciles preserve it: no changes, no inserted or voided ledger events', async () => {
  for (let i = 0; i < 2; i++) {
    const r = await reconcileUser(userId, { now: NOW });
    assert.deepEqual([r.changed, r.insertedEvents.length, r.voidedEvents.length, r.anomaly], [false, 0, 0, null]);
  }
  assert.equal((await resolveStreakState(userId, NOW)).streak, 10); // HQ display path agrees
  assert.equal((await state()).streak, 10);
});

test('a genuine next submission (Mon Dec 14) increments normally', async () => {
  await query(`insert into daily_scores (user_id, date, display_name, earned_way, best_self, ceo_mindset, grit, happiness, sleep, total_score, points)
    values ($1, '2026-12-14', 'QA', true, 8, 8, 8, 8, 8, 40, 40)`, [userId]);
  const r = await reconcileUser(userId, { now: new Date('2026-12-14T21:00:00Z') });
  assert.equal(r.anomaly, null);
  const s = await state();
  assert.deepEqual([s.streak, s.shields, s.lastDate], [11, 0, '2026-12-14']);
});

test('missed-day rule still applies afterwards: a closed miss with no shield resets', async () => {
  const r = await reconcileUser(userId, { now: new Date('2026-12-16T21:00:00Z'), dryRun: true }); // Tue Dec 15 missed, deadline Wed noon
  assert.equal(r.after.streak, 0);
});
