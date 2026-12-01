import { createHmac, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { query } from '../db.js';
import { signToken } from '../lib/jwt.js';
import { ACCOUNT_STATUS } from '../config/accountStatus.js';
import { ptDateString } from '../config/pacificTime.js';
import { resolveVolunteerMinutesForUser } from '../services/volunteerTimeService.js';

const router = Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lifetimeInSeconds = 30;

function verifiedSubject(req, signedPath) {
  const secret = process.env.INSPIRE_HQ_BRIDGE_SECRET;
  const userId = req.get('X-Inspire-HQ-Subject') ?? '';
  const timestamp = req.get('X-Inspire-HQ-Timestamp') ?? '';
  const signature = req.get('X-Inspire-HQ-Signature') ?? '';
  if (!secret || secret.length < 32 || !uuid.test(userId) || !/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) {
    return null;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > lifetimeInSeconds) return null;
  const signed = [req.method, signedPath, userId, timestamp].join('\n');
  const expected = createHmac('sha256', secret).update(signed).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? userId : null;
}

async function linkedMember(hqUserId) {
  const { rows: [member] } = await query(
    `select u.id, u.app_role, u.streak_count, u.streak_shields
       from inspire_hq_private.account_links link
       join public.users u on u.id = link.daily_user_id
      where link.hq_user_id = $1 and u.account_status = $2`,
    [hqUserId, ACCOUNT_STATUS.APPROVED],
  );
  return member;
}

router.post('/session', async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const hqUserId = verifiedSubject(req, '/api/inspire-hq/session');
  if (!hqUserId) return res.status(401).json({ error: 'Unauthorized.' });
  try {
    const member = await linkedMember(hqUserId);
    if (!member) return res.status(404).json({ error: 'No linked Inspire Daily account.' });
    return res.json({ token: signToken(member, '30s') });
  } catch (error) {
    return next(error);
  }
});

router.get('/overview', async (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  const hqUserId = verifiedSubject(req, '/api/inspire-hq/overview');
  if (!hqUserId) return res.status(401).json({ error: 'Unauthorized.' });

  try {
    const member = await linkedMember(hqUserId);
    if (!member) return res.status(404).json({ error: 'No linked Inspire Daily account.' });

    const [volunteerMinutes, { rows: badges }] = await Promise.all([
      resolveVolunteerMinutesForUser(member.id, '0001-01-01', ptDateString()),
      query(
        `select id::text, name, description, icon_emoji as icon, earned_date::text as "earnedOn"
           from public.badges where user_id = $1 order by earned_date desc, id`,
        [member.id],
      ),
    ]);
    return res.json({ volunteerMinutes, badges, streakDays: member.streak_count, shields: member.streak_shields });
  } catch (error) {
    return next(error);
  }
});

export default router;
