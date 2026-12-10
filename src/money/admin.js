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
import { PAYOUT_KINDS, forgetSettings, resolvePayout, settings, withdrawCommission } from './service.js';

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

/** Everything at a glance: balances, what M-Pesa should hold, what needs attention. */
router.get(
  '/summary',
  handle(async (_req, res) => {
    const DAY = 24 * 3600 * 1000;
    const since = new Date(Date.now() - 30 * DAY);
    const [wallets, userTotal, commission, hold, external, review, processing, lastBalance, s, last30, health] = await Promise.all([
      Wallet.countDocuments({ status: 'active' }),
      MoneyAccount.aggregate([{ $match: { _id: /^user:/ } }, { $group: { _id: null, n: { $sum: '$balance' } } }]),
      balanceOf(ACCOUNTS.commission),
      balanceOf(ACCOUNTS.hold),
      balanceOf(ACCOUNTS.mpesa),
      MoneyTxn.countDocuments({ status: 'review' }),
      MoneyTxn.countDocuments({ status: 'processing' }),
      MpesaBalance.findOne({ status: { $exists: true } }).sort({ updatedAt: -1 }).lean(),
      settings(),
      MoneyTxn.aggregate([
        { $match: { status: 'completed', completedAt: { $gte: since } } },
        { $group: { _id: '$kind', count: { $sum: 1 }, amount: { $sum: '$amount' }, fees: { $sum: '$fee' } } },
      ]),
      serviceHealth().catch((e) => ({ error: e.message })),
    ]);
    const inWallets = userTotal[0]?.n || 0;
    const by = Object.fromEntries(last30.map((r) => [r._id, r]));
    res.json({
      wallets,
      balances: {
        inWallets, // customers' money
        commission, // ChatApp's
        onTheWay: hold, // payouts waiting for M-Pesa
        // Everything above sits in the paybill: what M-Pesa should report (LED-04)
        expectedAtMpesa: -external,
      },
      mpesaBalance: lastBalance ? { at: lastBalance.updatedAt, status: lastBalance.status, balances: lastBalance.balances, desc: lastBalance.desc } : null,
      needsReview: review,
      processing,
      last30: {
        topups: by.topup || { count: 0, amount: 0 },
        sends: by.send || { count: 0, amount: 0 },
        withdrawals: by.withdrawal || { count: 0, amount: 0, fees: 0 },
        commissionWithdrawals: by.commission_withdrawal || { count: 0, amount: 0 },
      },
      settings: s,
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
  feeRate: z.number().min(0).max(0.1), // up to 10%
  feeMin: z.number().int().min(0).max(1000),
  feeFreeBelow: z.number().int().min(0).max(100_000),
  topupMax: z.number().int().min(10).max(250_000),
  sendMax: z.number().int().min(1).max(250_000),
  sendDailyMax: z.number().int().min(1).max(1_000_000),
  withdrawMax: z.number().int().min(10).max(250_000),
  withdrawDailyMax: z.number().int().min(10).max(1_000_000),
});

router.put(
  '/settings',
  handle(async (req, res) => {
    const body = settingsSchema.parse(req.body);
    await confirmPassword(req.userId, req.body.password);
    await MoneySettings.updateOne({ _id: 'main' }, { $set: { ...body, updatedBy: req.userId } }, { upsert: true });
    forgetSettings();
    await logAction(req.userId, 'money.settings', { details: `fee ${(body.feeRate * 100).toFixed(2)}% (min KES ${body.feeMin}, free below KES ${body.feeFreeBelow})` });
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
