import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { query, withTransaction } from '../db.js';
import { ageInYears } from '../lib/crypto.js';
import { signToken } from '../lib/jwt.js';
import { signupSchema } from '../lib/validators.js';
import { ACCOUNT_STATUS, PARENTAL_CONSENT_ENABLED, UNDER_AGE_THRESHOLD } from '../config/accountStatus.js';
import { ptDateString } from '../config/pacificTime.js';
import { createUser } from '../repositories/users.js';
import { resolveVolunteerTimeForUser } from '../services/volunteerTimeService.js';

const router = Router();
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const lifetimeInSeconds = 30;

function verifiedSubject(req, signedPath, hasBody = false) {
  const secret = process.env.INSPIRE_HQ_BRIDGE_SECRET;
  const userId = req.get('X-Inspire-HQ-Subject') ?? '';
  const timestamp = req.get('X-Inspire-HQ-Timestamp') ?? '';
  const signature = req.get('X-Inspire-HQ-Signature') ?? '';
  if (!secret || secret.length < 32 || !uuid.test(userId) || !/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{64}$/.test(signature)) {
    return null;
  }
  if (Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp)) > lifetimeInSeconds) return null;
  const fields = [req.method, signedPath, userId, timestamp];
  if (hasBody) {
    if (!req.body || typeof req.body !== 'object') return null;
    fields.push(createHash('sha256').update(JSON.stringify(req.body)).digest('hex'));
  }
  const signed = fields.join('\n');
  const expected = createHmac('sha256', secret).update(signed).digest();
  return timingSafeEqual(expected, Buffer.from(signature, 'hex')) ? userId : null;
}

async function linkedMember(hqUserId) {
  const { rows: [member] } = await query(
    `select u.id, u.app_role, u.streak_count, u.streak_shields
       from inspire_hq_private.account_links link
       join public.users u on u.id = link.daily_user_id
      where link.hq_user_id = $1 and u.account_status = $2
        and u.parental_consent_status is distinct from 'pending'`,
    [hqUserId, ACCOUNT_STATUS.APPROVED],
  );
  return member;
}

function verifyAccountRequest(req, res, next) {
  res.set('Cache-Control', 'private, no-store');
  const hqUserId = verifiedSubject(req, '/api/inspire-hq' + req.path, true);
  if (!hqUserId) return res.status(401).json({ error: 'Unauthorized.' });
  const email = z.string().trim().email().max(254).safeParse(req.body.email);
  if (!email.success) return res.status(400).json({ error: 'A verified Inspire HQ email is required.' });
  res.locals.hqAccount = { hqUserId, email: email.data.toLowerCase() };
  return next();
}

const accountChanges = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  keyGenerator: (_req, res) => res.locals.hqAccount.hqUserId,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many attempts. Please wait a few minutes and try again.' },
});

async function accountForEmail(runQuery, { hqUserId, email }) {
  const { rows: [existing] } = await runQuery(
    `select u.account_status, u.parental_consent_status
       from inspire_hq_private.account_links link
       join public.users u on u.id = link.daily_user_id
      where link.hq_user_id = $1`,
    [hqUserId],
  );
  if (existing) return { state: canOpen(existing) ? 'linked' : 'unavailable' };

  const { rows } = await runQuery(
    `select u.id, u.account_status, u.parental_consent_status, u.password_hash, link.hq_user_id
       from public.users u
       left join inspire_hq_private.account_links link on link.daily_user_id = u.id
      where lower(btrim(u.email)) = $1
      limit 2`,
    [email],
  );
  if (rows.length === 0) return { state: 'new' };
  const [member] = rows;
  if (rows.length !== 1 || member.hq_user_id || !canOpen(member)) return { state: 'unavailable' };
  return { state: 'verify', member };
}

function canOpen(user) {
  return user.account_status === ACCOUNT_STATUS.APPROVED && user.parental_consent_status !== 'pending';
}

async function insertLink(runQuery, hqUserId, dailyUserId) {
  const { rowCount } = await runQuery(
    `insert into inspire_hq_private.account_links (hq_user_id, daily_user_id) values ($1, $2)
     on conflict do nothing`,
    [hqUserId, dailyUserId],
  );
  return rowCount === 1;
}

function withAccountLock(account, work) {
  return withTransaction(async (client) => {
    const runQuery = client.query.bind(client);
    await runQuery('select pg_advisory_xact_lock(hashtext($1))', ['inspire-hq-member:' + account.hqUserId]);
    await runQuery('select pg_advisory_xact_lock(hashtext($1))', ['inspire-hq-email:' + account.email]);
    return work(runQuery);
  });
}

router.post('/account-status', verifyAccountRequest, async (_req, res, next) => {
  try {
    const { state } = await accountForEmail(query, res.locals.hqAccount);
    return res.json({ state });
  } catch (error) {
    return next(error);
  }
});

router.post('/connect', verifyAccountRequest, accountChanges, async (req, res, next) => {
  const password = z.string().min(1).max(1024).safeParse(req.body.password);
  if (!password.success) return res.status(400).json({ error: 'Enter your Inspire Daily password.' });
  const account = res.locals.hqAccount;
  try {
    const { state, member } = await accountForEmail(query, account);
    if (state === 'linked') return res.json({ state });
    if (state !== 'verify') return res.status(409).json({ error: 'This Daily account couldn’t be connected.' });
    if (!(await bcrypt.compare(password.data, member.password_hash))) {
      return res.status(401).json({ error: 'That Inspire Daily password did not match. Please try again.' });
    }

    const linked = await withAccountLock(account, async (runQuery) => {
      const current = await accountForEmail(runQuery, account);
      if (current.state === 'linked') return true;
      if (current.state !== 'verify' || current.member.id !== member.id ||
        current.member.password_hash !== member.password_hash) return false;
      return insertLink(runQuery, account.hqUserId, member.id);
    });
    if (linked) return res.json({ state: 'linked' });
    return res.status(409).json({ error: 'The account changed. Refresh and try again.' });
  } catch (error) {
    return next(error);
  }
});

const enrollSchema = signupSchema.pick({ firstName: true, lastName: true, birthday: true, appRole: true })
  .extend({ firstName: z.string().trim().min(1).max(80), lastName: z.string().trim().min(1).max(80) });

router.post('/enroll', verifyAccountRequest, accountChanges, async (req, res, next) => {
  const { email: _verifiedEmail, ...profileFields } = req.body;
  const profile = enrollSchema.safeParse(profileFields);
  if (!profile.success) return res.status(400).json({ error: 'Complete the name, birthday, and role fields.' });
  const birthday = new Date(profile.data.birthday + 'T00:00:00Z');
  const today = ptDateString();
  if (!Number.isFinite(birthday.getTime()) || birthday.toISOString().slice(0, 10) !== profile.data.birthday ||
    profile.data.birthday > today) {
    return res.status(400).json({ error: 'Enter a valid birthday.' });
  }
  if (PARENTAL_CONSENT_ENABLED && ageInYears(profile.data.birthday, today) < UNDER_AGE_THRESHOLD) {
    return res.status(403).json({ error: 'Contact Inspire HQ to complete your Daily setup with parental consent.' });
  }
  const account = res.locals.hqAccount;
  try {
    const passwordHash = await bcrypt.hash(randomBytes(32).toString('base64url'), 12);
    const linked = await withAccountLock(account, async (runQuery) => {
      const { state } = await accountForEmail(runQuery, account);
      if (state !== 'new') return state === 'linked';
      const member = await createUser({
        ...profile.data,
        email: account.email,
        passwordHash,
        accountStatus: ACCOUNT_STATUS.APPROVED,
        approvedAt: new Date().toISOString(),
      }, runQuery);
      // A conflict must roll back the unused member record as well.
      if (!(await insertLink(runQuery, account.hqUserId, member.id))) {
        throw new Error('Inspire HQ account link changed during enrollment.');
      }
      return true;
    });
    if (linked) return res.json({ state: 'linked' });
    return res.status(409).json({ error: 'A Daily account already uses this email. Refresh to connect it.' });
  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({ error: 'A Daily account already uses this email. Refresh to connect it.' });
    }
    return next(error);
  }
});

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

    const today = ptDateString();
    const [volunteerTime, { rows: badges }, { rows: [challenge] }] = await Promise.all([
      resolveVolunteerTimeForUser(member.id, '0001-01-01', today, { includeBreakdown: true }),
      query(
        `select id::text, name, description, icon_emoji as icon, earned_date::text as "earnedOn"
           from public.badges where user_id = $1 order by earned_date desc, id`,
        [member.id],
      ),
      query('select count(*)::int as "checkIns" from public.summer_entries where user_id = $1 and date <= $2', [member.id, today]),
    ]);
    return res.json({
      volunteerMinutes: volunteerTime.totalMinutes,
      volunteerBreakdown: volunteerTime.breakdown,
      badges, streakDays: member.streak_count, shields: member.streak_shields,
      ...(challenge.checkIns > 0 && { challengeCheckIns: challenge.checkIns }),
    });
  } catch (error) {
    return next(error);
  }
});

export default router;
