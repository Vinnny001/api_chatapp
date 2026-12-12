import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { User } from '#shared';
import { HttpError, handle } from '../middleware/errors.js';
import { logAction } from '../staff.js';
import { ACCOUNTS, balanceOf, verifyLedger } from './ledger.js';
import { MoneyAccount, MoneySettings, MoneyTxn, MpesaBalance, Wallet } from './models.js';
import { MpesaServiceError, requestBalance, requestStatus, serviceHealth } from './mpesa.js';
import { DEFAULT_PAYOUT_COSTS, PAYOUT_KINDS, feeMode, feeTable, forgetSettings, mpesaCostOf, resolvePayout, settings, withdrawCommission } from './service.js';
import { GroupItem } from '../groups/models.js';

// Admin page → Money (mounted under /api/admin/money, behind the admins-only check): what's held,
// ChatApp's commission and withdrawing it, every transaction, fees and limits, the ledger check
// and M-Pesa reconciliation (LED-04).

const router = Router();
const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid id');

/** Money actions on the admin page are confirmed with the admin's own password. */
async function confirmPassword(adminId, password) {
  const me = await User.findById(adminId).select('+passwordHash');
  if (!me?.passwordHash || !(await bcrypt.compare(String(password || ''), me.passwordHash))) throw new HttpError(403, 'Wrong password'); // (not 401: that would sign the admin out)
}

async function namesFor(ids) {
  const list = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }, 'name').lean();
  const wallets = await Wallet.find({ user: { $in: list.map((u) => u._id) } }, 'user fullName').lean();
  const walletName = new Map(wallets.map((w) => [String(w.user), w.fullName]));
  return new Map(list.map((u) => [String(u._id), walletName.get(String(u._id)) || u.name]));
}

const txnOut = (t, names) => ({
  id: String(t._id),
  kind: t.kind,
  status: t.status,
  amount: t.amount,
  fee: t.fee || 0,
  mpesaCost: t.mpesaCost ?? null,
  phone: t.phone || null,
  user: t.user ? { id: String(t.user), name: names.get(String(t.user)) || 'Deleted account' } : null,
  toUser: t.toUser ? { id: String(t.toUser), name: names.get(String(t.toUser)) || 'Deleted account' } : null,
  note: t.note || '',
  receipt: t.receipt || null,
  receiverName: t.receiverName || null,
  nameMismatch: !!t.nameMismatch,
  resultDesc: t.resultDesc || null,
  reviewReason: t.reviewReason || null,
  statusCheck: t.statusCheck || null,
  resolution: t.resolution ? { outcome: t.resolution.outcome, note: t.resolution.note, at: t.resolution.at, by: names.get(String(t.resolution.by)) || 'Admin' } : null,
  createdAt: t.createdAt,
  completedAt: t.completedAt || null,
});

/**
 * Everything at a glance (?days=1|7|30|90|365|0 for all time): balances, what M-Pesa should
 * hold, activity by kind, ChatApp's income against what M-Pesa charges, by day and by
 * withdrawal size, the biggest wallets and group pots, and what needs attention.
 */
router.get(
  '/summary',
  handle(async (req, res) => {
    const DAY = 24 * 3600 * 1000;
    const days = [1, 7, 30, 90, 365, 0].includes(Number(req.query.days)) ? Number(req.query.days) : 30;
    const since = days ? new Date(Date.now() - days * DAY) : new Date(0);
    const done = { status: 'completed', completedAt: { $gte: since } };
    const s = await settings();
    const [wallets, userTotal, potTotal, commission, hold, external, review, processing, failed, lastBalance, byKind, daily, payouts, topWallets, topPots, charges, health, newWallets] = await Promise.all([
      Wallet.countDocuments({ status: 'active' }),
      MoneyAccount.aggregate([{ $match: { _id: /^user:/ } }, { $group: { _id: null, n: { $sum: '$balance' }, funded: { $sum: { $cond: [{ $gt: ['$balance', 0] }, 1, 0] } } } }]),
      MoneyAccount.aggregate([{ $match: { _id: /^item:/ } }, { $group: { _id: null, n: { $sum: '$balance' } } }]),
      balanceOf(ACCOUNTS.commission),
      balanceOf(ACCOUNTS.hold),
      balanceOf(ACCOUNTS.mpesa),
      MoneyTxn.countDocuments({ status: 'review' }),
      MoneyTxn.countDocuments({ status: 'processing' }),
      MoneyTxn.countDocuments({ status: 'failed', updatedAt: { $gte: since } }),
      MpesaBalance.findOne({ status: { $exists: true } }).sort({ updatedAt: -1 }).lean(),
      MoneyTxn.aggregate([
        { $match: done },
        { $group: { _id: '$kind', count: { $sum: 1 }, amount: { $sum: '$amount' }, fees: { $sum: '$fee' }, cost: { $sum: { $ifNull: ['$mpesaCost', 0] } }, people: { $addToSet: '$user' } } },
        { $project: { count: 1, amount: 1, fees: 1, cost: 1, people: { $size: '$people' } } },
      ]),
      MoneyTxn.aggregate([
        { $match: { ...done, completedAt: { $gte: days && days <= 90 ? since : new Date(Date.now() - 30 * DAY) } } },
        { $group: { _id: { day: { $dateToString: { format: '%Y-%m-%d', date: '$completedAt', timezone: 'Africa/Nairobi' } }, kind: '$kind' }, amount: { $sum: '$amount' }, fees: { $sum: '$fee' }, cost: { $sum: { $ifNull: ['$mpesaCost', 0] } }, count: { $sum: 1 } } },
        { $sort: { '_id.day': -1 } },
      ]),
      MoneyTxn.find({ ...done, kind: { $in: ['withdrawal', 'group_withdrawal', 'commission_withdrawal'] } }, 'amount fee mpesaCost').limit(50_000).lean(),
      MoneyAccount.find({ _id: /^user:/, balance: { $gt: 0 } }).sort({ balance: -1 }).limit(10).lean(),
      MoneyAccount.find({ _id: /^item:/, balance: { $gt: 0 } }).sort({ balance: -1 }).limit(10).lean(),
      MoneyTxn.findOne({ chargesPaidFunds: { $ne: null } }, 'chargesPaidFunds completedAt').sort({ completedAt: -1 }).lean(),
      serviceHealth().catch((e) => ({ error: e.message })),
      Wallet.countDocuments({ createdAt: { $gte: since } }),
    ]);
    const by = Object.fromEntries(byKind.map((r) => [r._id, r]));
    const zero = { count: 0, amount: 0, fees: 0, cost: 0, people: 0 };
    const k = (name) => by[name] || zero;

    // Income vs M-Pesa's charges: commission comes only from withdrawals (users' and groups').
    const earned = k('withdrawal').fees + k('group_withdrawal').fees;
    const payoutCost = k('withdrawal').cost + k('group_withdrawal').cost + k('commission_withdrawal').cost;
    const topupCost = k('topup').cost + k('contribution').cost;
    // By withdrawal size: where the fee doesn't cover M-Pesa's charge.
    const edges = [0, 100, 500, 1000, 2500, 5000, 10000, 20000, 50000, Infinity];
    const bands = edges.slice(0, -1).map((lo, i) => ({ from: lo, to: edges[i + 1], count: 0, amount: 0, fees: 0, cost: 0, losing: 0 }));
    for (const p of payouts) {
      const b = bands.find((x) => p.amount >= x.from && p.amount < x.to);
      const cost = p.mpesaCost ?? mpesaCostOf(p.amount, s.payoutCosts, DEFAULT_PAYOUT_COSTS);
      b.count++;
      b.amount += p.amount;
      b.fees += p.fee || 0;
      b.cost += cost;
      if ((p.fee || 0) < cost) b.losing++;
    }

    // Names for the biggest wallets and group pots.
    const userIds = topWallets.map((a) => a._id.slice(5));
    const itemIds = topPots.map((a) => a._id.slice(5));
    const [walletNames, items] = await Promise.all([
      Wallet.find({ user: { $in: userIds } }, 'user fullName phone').lean(),
      GroupItem.find({ _id: { $in: itemIds } }, 'title type conversation status').populate('conversation', 'name').lean(),
    ]);
    const wn = new Map(walletNames.map((w) => [String(w.user), w]));
    const itemMap = new Map(items.map((i) => [String(i._id), i]));
    const dayMap = new Map();
    for (const r of daily) {
      const d = dayMap.get(r._id.day) || { day: r._id.day, topups: 0, sends: 0, withdrawals: 0, contributions: 0, groupPayouts: 0, fees: 0, cost: 0, count: 0 };
      const key = { topup: 'topups', send: 'sends', withdrawal: 'withdrawals', contribution: 'contributions', group_withdrawal: 'groupPayouts', group_send: 'groupPayouts' }[r._id.kind];
      if (key) d[key] += r.amount;
      d.fees += r.fees;
      d.cost += r.cost;
      d.count += r.count;
      dayMap.set(r._id.day, d);
    }

    res.json({
      days,
      wallets,
      fundedWallets: userTotal[0]?.funded || 0,
      newWallets,
      balances: {
        inWallets: userTotal[0]?.n || 0, // customers' money
        inGroupPots: potTotal[0]?.n || 0, // groups' money
        commission, // ChatApp's
        onTheWay: hold, // payouts waiting for M-Pesa
        expectedAtMpesa: -external, // everything above sits in the paybill (LED-04)
      },
      mpesaBalance: lastBalance ? { at: lastBalance.updatedAt, status: lastBalance.status, balances: lastBalance.balances, desc: lastBalance.desc } : null,
      chargesAccount: charges ? { balance: charges.chargesPaidFunds, at: charges.completedAt } : null,
      needsReview: review,
      processing,
      failed,
      period: {
        topups: k('topup'),
        sends: k('send'),
        withdrawals: k('withdrawal'),
        contributions: k('contribution'),
        groupWithdrawals: k('group_withdrawal'),
        groupSends: k('group_send'),
        groupRefunds: k('group_refund'),
        commissionWithdrawals: k('commission_withdrawal'),
      },
      profit: { earned, payoutCost, topupCost, net: earned - payoutCost - topupCost, losingPayouts: bands.reduce((n, b) => n + b.losing, 0) },
      bands: bands.filter((b) => b.count).map((b) => ({ ...b, to: Number.isFinite(b.to) ? b.to : null })),
      daily: [...dayMap.values()],
      topWallets: topWallets.map((a) => ({ user: a._id.slice(5), name: wn.get(a._id.slice(5))?.fullName || 'Deleted', phone: wn.get(a._id.slice(5))?.phone || '', balance: a.balance })),
      topPots: topPots.map((a) => {
        const i = itemMap.get(a._id.slice(5));
        return { item: a._id.slice(5), title: i?.title || '?', type: i?.type, status: i?.status, group: i?.conversation ? { id: String(i.conversation._id), name: i.conversation.name } : null, balance: a.balance };
      }),
      settings: { ...s, feeMode: feeMode(s), withdrawFees: feeTable(s), payoutCosts: s.payoutCosts?.length ? s.payoutCosts : DEFAULT_PAYOUT_COSTS, topupCosts: s.topupCosts || [] },
      service: health,
    });
  })
);

router.get(
  '/transactions',
  handle(async (req, res) => {
    const filter = {};
    if (['topup', 'send', 'withdrawal', 'commission_withdrawal', 'contribution', 'group_withdrawal', 'group_send', 'group_refund'].includes(req.query.kind)) filter.kind = req.query.kind;
    if (['pending', 'processing', 'completed', 'failed', 'review'].includes(req.query.status)) filter.status = req.query.status;
    if (req.query.flag === 'name') filter.nameMismatch = true;
    if (req.query.user && mongoose.isValidObjectId(req.query.user)) filter.$or = [{ user: req.query.user }, { toUser: req.query.user }];
    const q = String(req.query.q || '').trim();
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ receipt: rx }, { phone: rx }, ...(mongoose.isValidObjectId(q) ? [{ _id: q }] : [])];
    }
    if (req.query.before) filter.createdAt = { $lt: new Date(String(req.query.before)) };
    const list = await MoneyTxn.find(filter).sort({ createdAt: -1 }).limit(50).lean();
    const names = await namesFor(list.flatMap((t) => [t.user, t.toUser, t.resolution?.by]));
    res.json({ transactions: list.map((t) => txnOut(t, names)), hasMore: list.length === 50 });
  })
);

/** ChatApp's commission → an M-Pesa number (B2C). */
router.post(
  '/commission/withdraw',
  handle(async (req, res) => {
    const { amount, phone, password } = z.object({ amount: z.number().int().min(10), phone: z.string().min(9).max(16), password: z.string().min(1) }).parse(req.body);
    await confirmPassword(req.userId, password);
    const key = req.get('Idempotency-Key') || crypto.randomUUID();
    const t = await withdrawCommission(req.userId, { amount, phone, key });
    await logAction(req.userId, 'money.commissionWithdrawn', { details: `KES ${amount} to ${t.phone} · ${t.status}` });
    const names = await namesFor([req.userId]);
    res.status(201).json({ transaction: txnOut(t.toObject ? t.toObject() : t, names) });
  })
);

const settingsSchema = z.object({
  feeMode: z.enum(['table', 'percent']),
  // The percentage rule
  feeRate: z.number().min(0).max(0.1), // up to 10%
  feeMin: z.number().int().min(0).max(1000),
  feeFreeBelow: z.number().int().min(0).max(100_000),
  // The withdrawal fee table: ranges in increasing order, fees that never go down.
  withdrawFees: z
    .array(z.object({ upTo: z.number().int().min(1).max(10_000_000), fee: z.number().int().min(0).max(10_000) }))
    .min(1)
    .max(30)
    .refine((t) => t.every((b, i) => i === 0 || (b.upTo > t[i - 1].upTo && b.fee >= t[i - 1].fee)), 'Ranges must go up, and a bigger amount can’t have a smaller fee'),
  topupMax: z.number().int().min(10).max(250_000),
  sendMax: z.number().int().min(1).max(250_000),
  sendDailyMax: z.number().int().min(1).max(1_000_000),
  withdrawMax: z.number().int().min(10).max(250_000),
  withdrawDailyMax: z.number().int().min(10).max(1_000_000),
  // M-Pesa's charges to ChatApp by amount band (the admin sets the paybill's real tariff)
  payoutCosts: z.array(z.object({ upTo: z.number().int().min(1).max(10_000_000), fee: z.number().min(0).max(10_000) })).max(30).optional(),
  topupCosts: z.array(z.object({ upTo: z.number().int().min(1).max(10_000_000), fee: z.number().min(0).max(10_000) })).max(30).optional(),
});

router.put(
  '/settings',
  handle(async (req, res) => {
    const body = settingsSchema.parse(req.body);
    await confirmPassword(req.userId, req.body.password);
    await MoneySettings.updateOne({ _id: 'main' }, { $set: { ...body, updatedBy: req.userId } }, { upsert: true });
    forgetSettings();
    await logAction(req.userId, 'money.settings', { details: body.feeMode === 'percent' ? `withdrawal fee ${(body.feeRate * 100).toFixed(2)}% (min KES ${body.feeMin}, free below KES ${body.feeFreeBelow})` : `withdrawal fee table: ${body.withdrawFees.map((b) => `≤${b.upTo}:${b.fee}`).join(' ')}` });
    res.json({ settings: await settings() });
  })
);

/** Recomputes every ledger hash and balance (LED-02). */
router.post(
  '/verify',
  handle(async (req, res) => {
    const result = await verifyLedger();
    await logAction(req.userId, 'money.ledgerChecked', { details: result.ok ? `${result.entries} entries, all correct` : `${result.problems.length} problem(s)` });
    res.json(result);
  })
);

/** Asks M-Pesa for the paybill balance (the answer arrives in a few seconds). */
router.post(
  '/mpesa-balance',
  handle(async (req, res) => {
    const ref = `bal-${crypto.randomBytes(6).toString('hex')}`;
    await MpesaBalance.create({ ref, requestedBy: req.userId });
    try {
      await requestBalance(ref);
    } catch (e) {
      await MpesaBalance.updateOne({ ref }, { $set: { status: 'failed', desc: e.message } });
      throw new HttpError(e instanceof MpesaServiceError ? e.status : 502, e.message);
    }
    res.json({ ok: true, ref });
  })
);

router.get(
  '/mpesa-balance/:ref',
  handle(async (req, res) => {
    const b = await MpesaBalance.findOne({ ref: req.params.ref }).lean();
    if (!b) throw new HttpError(404, 'Not found');
    res.json({ status: b.status || 'pending', balances: b.balances || null, desc: b.desc || null, at: b.updatedAt });
  })
);

/** Asks M-Pesa what happened to a payout (the answer is recorded on it). */
router.post(
  '/transactions/:id/check',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const t = await MoneyTxn.findById(id);
    if (!t || !PAYOUT_KINDS.includes(t.kind)) throw new HttpError(404, 'Payout not found');
    try {
      await requestStatus(String(t._id));
    } catch (e) {
      throw new HttpError(e instanceof MpesaServiceError ? e.status : 502, e.message);
    }
    await logAction(req.userId, 'money.payoutChecked', { user: t.user, details: `KES ${t.amount} to ${t.phone}` });
    res.json({ ok: true });
  })
);

/** A payout under review: it was paid (settle) or it wasn't (refund). */
router.post(
  '/transactions/:id/resolve',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const { outcome, note, password } = z.object({ outcome: z.enum(['paid', 'refund']), note: z.string().trim().min(5, 'Say how you know (at least 5 characters)').max(300), password: z.string().min(1) }).parse(req.body);
    await confirmPassword(req.userId, password);
    const t = await resolvePayout(req.userId, id, { outcome, note });
    await logAction(req.userId, outcome === 'paid' ? 'money.payoutConfirmed' : 'money.payoutRefunded', { user: t.user, details: `KES ${t.amount} · ${note}` });
    const names = await namesFor([t.user, req.userId]);
    res.json({ transaction: txnOut(t.toObject(), names) });
  })
);

/** One person's wallet (account details on the admin page). */
export async function walletSummary(userId) {
  const w = await Wallet.findOne({ user: userId }).lean();
  if (!w) return null;
  const [balance, counts] = await Promise.all([
    balanceOf(ACCOUNTS.user(userId)),
    MoneyTxn.aggregate([{ $match: { $or: [{ user: w.user }, { toUser: w.user }], status: 'completed' } }, { $group: { _id: '$kind', n: { $sum: 1 } } }]),
  ]);
  return {
    status: w.status,
    fullName: w.fullName,
    idType: w.idType,
    idLast: w.idLast,
    phone: w.phone,
    balance,
    destination: w.destination?.phone || null,
    confirmedNumbers: w.verifiedPhones,
    since: w.createdAt,
    transactions: Object.fromEntries(counts.map((c) => [c._id, c.n])),
  };
}

export default router;
