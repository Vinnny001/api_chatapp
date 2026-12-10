import { Router } from 'express';
import mongoose from 'mongoose';
import { Conversation, User } from '#shared';
import { HttpError, handle } from '../middleware/errors.js';
import { logAction } from '../staff.js';
import { ACCOUNTS } from '../money/ledger.js';
import { MoneyAccount, Wallet } from '../money/models.js';
import { readDoc, sendDoc } from './docs.js';
import { DISPUTE_TYPES, financeOf, resolveDispute, reviewFinance } from './finance.js';
import { Contribution, GroupDispute, GroupFinance, GroupItem, GroupVote, GroupWithdrawal, RoleVerification, SecureDoc } from './models.js';
import { reviewVerification } from './verification.js';

// Admin page → Groups (mounted under /api/admin/groups, admins only): the platform team's queue
// (spec 20.2 "Platform console"): ID verifications, group payment requests and disputes.
// Every look at a document or a person's ID is logged (PRV-05).

const router = Router();
const oid = (v) => {
  if (!mongoose.isValidObjectId(v)) throw new HttpError(400, 'Invalid id');
  return String(v);
};

async function names(ids) {
  const list = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }, 'name username phone').lean();
  return new Map(list.map((u) => [String(u._id), { id: String(u._id), name: u.name, username: u.username || null, phone: u.phone }]));
}

router.get(
  '/queue',
  handle(async (_req, res) => {
    const [verifications, requests, disputes] = await Promise.all([
      RoleVerification.find({ status: 'submitted' }).sort({ submittedAt: 1 }).limit(100).lean(),
      GroupFinance.find({ state: 'platform_review' }).sort({ updatedAt: 1 }).limit(100).lean(),
      GroupDispute.find({ status: { $in: ['open', 'needs_info', 'member_vote'] } }).sort({ createdAt: 1 }).limit(100).lean(),
    ]);
    const convs = await Conversation.find({ _id: { $in: [...requests.map((r) => r.conversation), ...disputes.map((d) => d.conversation)] } }, 'name participants').lean();
    const convMap = new Map(convs.map((c) => [String(c._id), c]));
    const people = await names([...verifications.map((v) => v.user), ...requests.map((r) => r.officiatingAdmin), ...disputes.map((d) => d.raisedBy)]);
    const group = (id) => {
      const c = convMap.get(String(id));
      return c ? { id: String(c._id), name: c.name || 'Group', members: c.participants.length } : { id: String(id), name: 'Deleted group', members: 0 };
    };
    res.json({
      verifications: verifications.map((v) => ({ user: people.get(String(v.user)) || { id: String(v.user), name: 'Deleted account' }, fullName: v.fullName, submittedAt: v.submittedAt, pep: v.pep })),
      financeRequests: requests.map((r) => ({ group: group(r.conversation), admin: people.get(String(r.officiatingAdmin)) || null, groupType: r.request?.groupType, submittedAt: r.request?.submittedAt })),
      disputes: disputes.map((d) => ({ id: String(d._id), group: group(d.conversation), raisedBy: people.get(String(d.raisedBy)) || null, type: d.type, typeLabel: DISPUTE_TYPES[d.type], status: d.status, createdAt: d.createdAt, overdue: Date.now() - d.createdAt > 48 * 3600_000 })),
    });
  })
);

/** Groups with payments (any state but off), newest first. */
router.get(
  '/groups',
  handle(async (_req, res) => {
    const list = await GroupFinance.find({ $or: [{ state: { $ne: 'off' } }, { historyStartedAt: { $exists: true } }] }).sort({ updatedAt: -1 }).limit(200).lean();
    const convs = await Conversation.find({ _id: { $in: list.map((f) => f.conversation) } }, 'name participants').lean();
    const convMap = new Map(convs.map((c) => [String(c._id), c]));
    const items = await GroupItem.find({ conversation: { $in: list.map((f) => f.conversation) } }, '_id conversation').lean();
    const balances = await MoneyAccount.find({ _id: { $in: items.map((i) => ACCOUNTS.item(i._id)) } }).lean();
    const byItem = new Map(balances.map((b) => [b._id, b.balance]));
    const pot = new Map();
    for (const i of items) pot.set(String(i.conversation), (pot.get(String(i.conversation)) || 0) + (byItem.get(ACCOUNTS.item(i._id)) || 0));
    res.json({
      groups: list.map((f) => ({ id: String(f.conversation), name: convMap.get(String(f.conversation))?.name || 'Deleted group', members: convMap.get(String(f.conversation))?.participants.length || 0, state: f.state, pot: pot.get(String(f.conversation)) || 0, updatedAt: f.updatedAt })),
    });
  })
);

router.get(
  '/verifications/:userId',
  handle(async (req, res) => {
    const userId = oid(req.params.userId);
    const v = await RoleVerification.findOne({ user: userId }).select('+idNumber').lean();
    if (!v) throw new HttpError(404, 'No verification');
    const [people, wallet] = await Promise.all([names([userId, v.reviewedBy]), Wallet.findOne({ user: userId }, 'fullName phone createdAt').lean()]);
    await logAction(req.userId, 'groups.verificationViewed', { user: userId, details: 'ID details opened' });
    res.json({
      verification: {
        user: people.get(userId),
        status: v.status,
        fullName: v.fullName,
        walletName: wallet?.fullName || null,
        walletPhone: wallet?.phone || null,
        idType: v.idType,
        idNumber: v.idNumber,
        permitNumber: v.permitNumber || null,
        dateOfBirth: v.dateOfBirth,
        county: v.county,
        town: v.town,
        kraPin: v.kraPin || null,
        pep: v.pep,
        pepDetails: v.pepDetails || null,
        documents: { idFront: v.documents?.idFront ? String(v.documents.idFront) : null, idBack: v.documents?.idBack ? String(v.documents.idBack) : null, selfie: v.documents?.selfie ? String(v.documents.selfie) : null },
        consent: v.consent,
        submittedAt: v.submittedAt,
        reviewedBy: v.reviewedBy ? people.get(String(v.reviewedBy))?.name : null,
        reviewedAt: v.reviewedAt || null,
        reviewNote: v.reviewNote || null,
      },
    });
  })
);

router.post(
  '/verifications/:userId/review',
  handle(async (req, res) => {
    const userId = oid(req.params.userId);
    const { decision, note } = req.body || {};
    await reviewVerification(req.userId, userId, { decision, note });
    await logAction(req.userId, `groups.verification.${decision}`, { user: userId, details: note || '' });
    res.json({ ok: true });
  })
);

/** A private document, decrypted for staff. Logged with the reason given (PRV-05). */
router.get(
  '/documents/:id',
  handle(async (req, res) => {
    const id = oid(req.params.id);
    const meta = await SecureDoc.findById(id, 'owner purpose').lean();
    if (!meta) throw new HttpError(404, 'Document not found');
    await logAction(req.userId, 'groups.documentViewed', { user: meta.owner, details: `${meta.purpose}${req.query.why ? ` · ${String(req.query.why).slice(0, 100)}` : ''}` });
    sendDoc(res, await readDoc(id));
  })
);

/** One group's full money record for staff: identities behind private gifts included (HIS-04). */
router.get(
  '/finance/:id',
  handle(async (req, res) => {
    const conv = await Conversation.findById(oid(req.params.id));
    if (!conv) throw new HttpError(404, 'Group not found');
    const f = await financeOf(conv);
    const [items, contribs, withdrawals, disputes, votes] = await Promise.all([
      GroupItem.find({ conversation: conv._id }).sort({ createdAt: -1 }).lean(),
      Contribution.find({ conversation: conv._id }).sort({ createdAt: -1 }).limit(200).lean(),
      GroupWithdrawal.find({ conversation: conv._id }).sort({ createdAt: -1 }).limit(50).lean(),
      GroupDispute.find({ conversation: conv._id }).sort({ createdAt: -1 }).limit(50).lean(),
      GroupVote.find({ conversation: conv._id }).sort({ createdAt: -1 }).limit(30).lean(),
    ]);
    const balances = await MoneyAccount.find({ _id: { $in: items.map((i) => ACCOUNTS.item(i._id)) } }).lean();
    const byItem = new Map(balances.map((b) => [b._id, b.balance]));
    const people = await names([
      f.officiatingAdmin,
      f.treasurer,
      ...f.signatories,
      ...conv.participants.map((p) => p.user),
      ...contribs.map((c) => c.user),
      ...withdrawals.flatMap((w) => [w.requestedBy, w.destination?.user, ...w.approvals.map((a) => a.user)]),
      ...disputes.map((d) => d.raisedBy),
    ]);
    const verified = new Set((await RoleVerification.find({ user: { $in: conv.participants.map((p) => p.user) }, status: 'approved' }, 'user').lean()).map((v) => String(v.user)));
    const who = (id) => (id ? people.get(String(id)) || { id: String(id), name: 'Deleted account' } : null);
    await logAction(req.userId, 'groups.financeViewed', { details: `${conv.name || 'Group'} (${conv._id})` });
    res.json({
      group: { id: String(conv._id), name: conv.name || 'Group', members: conv.participants.map((p) => ({ ...who(p.user), admin: p.role === 'admin', verified: verified.has(String(p.user)), joinedAt: p.joinedAt })) },
      finance: {
        state: f.state,
        officiatingAdmin: who(f.officiatingAdmin),
        treasurer: who(f.treasurer),
        signatories: f.signatories.map(who),
        rolesState: f.rolesState,
        request: f.request ? { ...f.request, registrationDoc: f.request.registrationDoc ? String(f.request.registrationDoc) : null, vote: undefined } : null,
        destinations: f.destinations,
        review: f.review || null,
      },
      votes: votes.map((v) => ({ id: String(v._id), type: v.type, title: v.title, status: v.status, threshold: v.threshold, eligible: v.eligible.length, allow: v.responses.filter((r) => r.response === 'allow').length, disallow: v.responses.filter((r) => r.response === 'disallow').length, closesAt: v.closesAt, result: v.result || null })),
      items: items.map((i) => ({ id: String(i._id), type: i.type, title: i.title, status: i.status, balance: byItem.get(ACCOUNTS.item(i._id)) || 0, raised: i.raised, target: i.target || i.total || null, termination: i.termination || null, refund: i.refund || null, createdAt: i.createdAt })),
      contributions: contribs.map((c) => ({ id: String(c._id), item: String(c.item), user: who(c.user), amount: c.amount, source: c.source, visibility: c.visibility, status: c.status, receipt: c.receipt || null, at: c.createdAt })),
      withdrawals: withdrawals.map((w) => ({ id: String(w._id), item: String(w.item), amount: w.amount, fee: w.fee, destination: { ...w.destination, user: w.destination.user ? who(w.destination.user) : null }, reason: w.reason, status: w.status, requestedBy: who(w.requestedBy), approvals: w.approvals.map((a) => ({ user: who(a.user), decision: a.decision, at: a.at })), document: w.document ? String(w.document) : null, resultNote: w.resultNote || null, createdAt: w.createdAt })),
      disputes: disputes.map((d) => ({ id: String(d._id), type: d.type, typeLabel: DISPUTE_TYPES[d.type], status: d.status, raisedBy: who(d.raisedBy), description: d.description, requestedOutcome: d.requestedOutcome || null, item: d.item ? String(d.item) : null, withdrawal: d.withdrawal ? String(d.withdrawal) : null, documents: d.documents.map(String), resolution: d.resolution || null, createdAt: d.createdAt })),
    });
  })
);

router.post(
  '/finance/:id/review',
  handle(async (req, res) => {
    const id = oid(req.params.id);
    const { decision, note } = req.body || {};
    await reviewFinance(req.userId, id, { decision, note });
    await logAction(req.userId, `groups.finance.${decision}`, { details: `group ${id}${note ? ` · ${note}` : ''}` });
    res.json({ ok: true });
  })
);

router.post(
  '/disputes/:id/resolve',
  handle(async (req, res) => {
    const d = await resolveDispute(req.userId, oid(req.params.id), req.body || {});
    await logAction(req.userId, `groups.dispute.${req.body?.outcome}`, { user: d.raisedBy, details: `${DISPUTE_TYPES[d.type]} · ${req.body?.note || ''}` });
    res.json({ ok: true, status: d.status });
  })
);

export default router;
