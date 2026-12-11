/**
 * Canonical volunteer/project-time resolver — the ONE place that answers
 * "how many volunteer/project minutes did this happen in this period,"
 * whether that time was logged the old way (Daily Scores' `volunteer_hours`,
 * historical/legacy) or the new way (Inspire Challenge's `project_minutes`,
 * current). Nothing else should sum either column directly for a
 * user-facing total — call this instead, so legacy and current data are
 * never both counted for the same day and every caller (HQ Monthly
 * Snapshot, Inspire Challenge's "hours this month" display, Summary Agent)
 * agrees on the same number.
 *
 * The split is a hard date boundary, not a per-row migration: dates before
 * PROJECT_WORK_LAUNCH_DATE are read from daily_scores.volunteer_hours
 * (untouched, never rewritten — that historical data stays exactly as
 * imported/submitted); dates on/after it are read from
 * summer_entries.project_minutes. A period that spans the boundary (e.g. a
 * month picker landing on the launch month) correctly sums both halves.
 *
 * A small number of migrated users also carry a `base44_checkpoints` row
 * with `volunteer_minutes_checkpoint` set — a cumulative "as of
 * checkpoint_date" total for historical hours that never made it into a
 * real dated row (no raw Daily Score/Challenge submission exists to attach
 * them to, so inventing one would fabricate every other field on that row —
 * see base44Checkpoints.js). This is only ever safe to add to a WHOLE-period
 * total whose start reaches back on/before checkpoint_date, matched with
 * excluding real rows from the raw sum (same pattern as the Challenge-points
 * checkpoint) — never to a per-day breakdown, which has no way to honestly
 * place an aggregate on one day. Every caller here computes a whole-period
 * total, so this is safe everywhere it's applied; a caller needing a
 * day-by-day trend must keep reading raw rows directly and simply won't show
 * the checkpoint's contribution as any single day's bar, which is the
 * honest outcome.
 *
 * Critically, that exclusion is bounded to the checkpoint's own
 * `challenge_period` month (checkpoint_date's month), NOT "everything ever
 * before checkpoint_date" — a checkpointed user can have entirely real,
 * unrelated legacy volunteer hours in earlier months (e.g. June-August,
 * before any migration checkpoint existed), and an unbounded exclusion
 * would silently drop those from an all-time total the moment a checkpoint
 * is set. Only real rows that fall WITHIN the checkpoint's own month AND
 * on/before checkpoint_date are excluded/replaced; every other month's real
 * rows are always summed normally, checkpoint or not.
 */
import { query } from '../db.js';
import { PROJECT_WORK_LAUNCH_DATE } from '../config/constants.js';
import { getCheckpointForUser, getAllCheckpoints } from '../repositories/base44Checkpoints.js';
import { volunteerCategories, volunteerEvents } from '../lib/volunteerDetails.js';

const hourTypeLabels = new Map(volunteerCategories.map(({ value, label }) => [value, label]));
// Keep the label for hours recorded before TAO was removed from the form.
const eventLabels = new Map([['tao', 'TAO'], ...volunteerEvents.map(({ value, label }) => [value, label])]);

/** First day ('YYYY-MM-01') of a checkpoint's own challenge_period
 * ('YYYY-MM'), or null if the checkpoint has no period-scoped data — a
 * volunteer-minutes checkpoint with no challenge_period has no month to
 * bound its exclusion to, so it's simply not applied rather than guessed. */
function checkpointPeriodStart(checkpoint) {
  return checkpoint?.challenge_period ? `${checkpoint.challenge_period}-01` : null;
}

/** One user, one period. Returns total minutes (legacy hours -> minutes,
 * rounded, + current minutes, + any applicable checkpoint minutes), never
 * negative, never fabricated. */
export async function resolveVolunteerMinutesForUser(userId, startDate, endDate) {
  const { totalMinutes } = await resolveVolunteerTimeForUser(userId, startDate, endDate);
  return totalMinutes;
}

/** The same total with an optional breakdown of entries that recorded both selections. */
export async function resolveVolunteerTimeForUser(userId, startDate, endDate, { includeBreakdown = false } = {}) {
  const checkpoint = await getCheckpointForUser(userId);
  const periodStart = checkpointPeriodStart(checkpoint);
  const applies = checkpoint?.volunteer_minutes_checkpoint != null && periodStart && startDate <= checkpoint.checkpoint_date;
  const cpDate = applies ? checkpoint.checkpoint_date : null;
  const cpPeriodStart = applies ? periodStart : null;
  const classification = includeBreakdown
    ? `volunteer_details->>'category' as category, volunteer_details->>'eventType' as "eventType",`
    : '';

  const [legacyRes, currentRes] = await Promise.all([
    query(
      `select coalesce(sum(volunteer_hours), 0)::float as hours
         from daily_scores
        where user_id = $1 and date between $2 and $3 and date < $4
          and not (date >= coalesce($5::date, '9999-12-31'::date) and date <= coalesce($6::date, '0001-01-01'::date))`,
      [userId, startDate, endDate, PROJECT_WORK_LAUNCH_DATE, cpPeriodStart, cpDate]
    ),
    query(
      `select ${classification} coalesce(sum(project_minutes), 0)::int as minutes
         from summer_entries
        where user_id = $1 and date between $2 and $3 and date >= $4
          and not (date >= coalesce($5::date, '9999-12-31'::date) and date <= coalesce($6::date, '0001-01-01'::date))
          ${includeBreakdown ? 'group by 1, 2' : ''}`,
      [userId, startDate, endDate, PROJECT_WORK_LAUNCH_DATE, cpPeriodStart, cpDate]
    ),
  ]);
  const legacyMinutes = Math.round(Number(legacyRes.rows[0].hours) * 60);
  const checkpointMinutes = applies ? checkpoint.volunteer_minutes_checkpoint : 0;
  const currentMinutes = currentRes.rows.reduce((total, row) => total + row.minutes, 0);
  const totalMinutes = legacyMinutes + currentMinutes + checkpointMinutes;
  if (!includeBreakdown) return { totalMinutes };

  const breakdown = currentRes.rows.flatMap(({ category, eventType, minutes }) => {
    const hourType = hourTypeLabels.get(category);
    const event = eventLabels.get(eventType);
    return hourType && event && minutes > 0 ? [{ hourType, event, minutes }] : [];
  });
  breakdown.sort((a, b) => b.minutes - a.minutes || a.hourType.localeCompare(b.hourType) || a.event.localeCompare(b.event));
  return { totalMinutes, breakdown };
}

/**
 * Whole-program breakdown for a period — one pair of GROUP BY queries
 * (never N+1 per participant), merged in JS. Scoped to
 * system_role='participant' to match every other HQ program-total query.
 * Returns { totalMinutes, byUser: Map<user_id, minutes> }.
 */
export async function resolveVolunteerMinutesForProgram(startDate, endDate) {
  const checkpoints = await getAllCheckpoints();

  const [legacyRes, currentRes] = await Promise.all([
    query(
      `select ds.user_id, coalesce(sum(ds.volunteer_hours), 0)::float as hours
         from daily_scores ds
         join users u on u.id = ds.user_id
         left join base44_checkpoints bc on bc.user_id = ds.user_id and bc.volunteer_minutes_checkpoint is not null
              and bc.challenge_period is not null and $1 <= bc.checkpoint_date
        where u.system_role = 'participant' and ds.date between $1 and $2 and ds.date < $3
          and not (ds.date >= coalesce((bc.challenge_period || '-01')::date, '9999-12-31'::date) and ds.date <= coalesce(bc.checkpoint_date, '0001-01-01'::date))
        group by ds.user_id`,
      [startDate, endDate, PROJECT_WORK_LAUNCH_DATE]
    ),
    query(
      `select se.user_id, coalesce(sum(se.project_minutes), 0)::int as minutes
         from summer_entries se
         join users u on u.id = se.user_id
         left join base44_checkpoints bc on bc.user_id = se.user_id and bc.volunteer_minutes_checkpoint is not null
              and bc.challenge_period is not null and $1 <= bc.checkpoint_date
        where u.system_role = 'participant' and se.date between $1 and $2 and se.date >= $3
          and not (se.date >= coalesce((bc.challenge_period || '-01')::date, '9999-12-31'::date) and se.date <= coalesce(bc.checkpoint_date, '0001-01-01'::date))
        group by se.user_id`,
      [startDate, endDate, PROJECT_WORK_LAUNCH_DATE]
    ),
  ]);

  const byUser = new Map();
  for (const row of legacyRes.rows) {
    byUser.set(row.user_id, (byUser.get(row.user_id) || 0) + Math.round(Number(row.hours) * 60));
  }
  for (const row of currentRes.rows) {
    byUser.set(row.user_id, (byUser.get(row.user_id) || 0) + row.minutes);
  }
  // Add each checkpointed user's baseline exactly once, only for a query
  // window whose start reaches back on/before their checkpoint_date — see
  // resolveVolunteerMinutesForUser's cpDate gate for why that's required.
  for (const [userId, cp] of checkpoints) {
    if (cp.volunteer_minutes_checkpoint != null && cp.challenge_period && startDate <= cp.checkpoint_date) {
      byUser.set(userId, (byUser.get(userId) || 0) + cp.volunteer_minutes_checkpoint);
    }
  }

  let totalMinutes = 0;
  for (const minutes of byUser.values()) totalMinutes += minutes;
  return { totalMinutes, byUser };
}

export function minutesToHours(minutes) {
  return Math.round((minutes / 60) * 10) / 10;
}
