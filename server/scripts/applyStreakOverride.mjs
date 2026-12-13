// Audited, single-user streak override (admin correction).
//
// Records "as of the end of DATE, this user's streak is N" as a
// `[replay-override]` row in streak_admin_corrections, which the canonical
// replay (src/lib/streakEngine.js) applies on that date. Real Daily Scores,
// Challenge points, volunteer totals, the shield balance, the shield ledger
// and the Base44 checkpoint are never touched. Then it runs ONE normal
// reconcile for this user so users.streak_count is re-derived (not set).
//
// Dry run by default; --apply writes. Re-running with the same arguments is
// harmless: an identical override is detected and not inserted again.
//
//   node scripts/applyStreakOverride.mjs --user <uuid> --expect-name "First Last" \
//     --date YYYY-MM-DD --streak N --applied-by <staff uuid> --reason "..." [--apply]
import { withTransaction, pool } from '../src/db.js';
import { REPLAY_OVERRIDE_REASON_PREFIX } from '../src/lib/streakEngine.js';
import { reconcileUser } from '../src/services/streakService.js';

const arg = (k) => { const i = process.argv.indexOf(`--${k}`); return i > -1 ? process.argv[i + 1] : undefined; };
const userId = arg('user'), expectName = arg('expect-name'), date = arg('date'), appliedBy = arg('applied-by'), note = arg('reason');
const streak = Number(arg('streak')); const apply = process.argv.includes('--apply');
if (!/^[0-9a-f-]{36}$/.test(userId || '') || !/^[0-9a-f-]{36}$/.test(appliedBy || '')) throw new Error('--user and --applied-by must be uuids');
if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('--date must be YYYY-MM-DD');
if (!Number.isInteger(streak) || streak < 0 || streak > 3660) throw new Error('--streak must be a whole number >= 0');
if (!expectName || !note) throw new Error('--expect-name and --reason are required');
const reason = `${REPLAY_OVERRIDE_REASON_PREFIX}${note}`;

const outcome = await withTransaction(async (client) => {
  // Same per-user lock as reconcileUser: no reconcile can interleave with this.
  await client.query('select pg_advisory_xact_lock(hashtext($1))', [`streak:${userId}`]);
  const { rows: [u] } = await client.query(
    'select id, first_name, last_name, streak_count, streak_shields, account_status from users where id = $1 for update', [userId]);
  if (!u) throw new Error('user not found');
  if (`${u.first_name} ${u.last_name}`.trim().toLowerCase() !== expectName.trim().toLowerCase()) throw new Error(`user ${userId} is not "${expectName}"`);
  const { rows: [admin] } = await client.query('select id, system_role, account_status from users where id = $1', [appliedBy]);
  if (!admin || !['staff', 'admin', 'super_admin'].includes(admin.system_role) || admin.account_status !== 'approved') throw new Error('--applied-by must be an approved staff/admin account');
  const { rows: existing } = await client.query(
    `select id from streak_admin_corrections where user_id = $1 and correction_date = $2 and corrected_streak = $3 and reason like $4`,
    [userId, date, streak, `${REPLAY_OVERRIDE_REASON_PREFIX}%`]);
  const plan = { user: `${u.first_name} ${u.last_name}`, before: { streak: u.streak_count, shields: u.streak_shields }, override: { date, streak }, alreadyRecorded: existing.length > 0 };
  if (!apply || existing.length) return plan;
  const { rows: [row] } = await client.query(
    `insert into streak_admin_corrections (user_id, correction_date, pre_correction_streak, corrected_streak, reason, applied_by)
     values ($1, $2, $3, $4, $5, $6) returning id, applied_at`,
    [userId, date, u.streak_count, streak, reason, appliedBy]);
  return { ...plan, inserted: row };
});
console.log(JSON.stringify({ mode: apply ? 'APPLY' : 'DRY-RUN', ...outcome }, null, 1));

// Re-derive stored state through the canonical path (dry run reports only).
const rec = await reconcileUser(userId, { source: 'admin-override', dryRun: !apply });
console.log(JSON.stringify({ reconcile: { before: rec.before, after: rec.after, changed: rec.changed, insertedEvents: rec.insertedEvents, voidedEvents: rec.voidedEvents, anomaly: rec.anomaly } }, null, 1));
await pool.end();
