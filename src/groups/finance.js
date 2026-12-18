import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { Conversation, User, createMessage, idOf } from '#shared';
import { HttpError } from '../middleware/errors.js';
import { broadcastMessage, emitToConversations, emitToUser } from '../realtime.js';
import { ACCOUNTS, InsufficientFunds, balanceOf, inTransaction, post } from '../money/ledger.js';
import { MoneyAccount, MoneyTxn, Wallet } from '../money/models.js';
import { MpesaServiceError, requestStk } from '../money/mpesa.js';
import { checkPin, dispatchPayout, groupUnverifiedCap, kenyan, money, moneyHooks, requireWallet, settings, tell, walletOf, withdrawalFee } from '../money/service.js';
import { ownDocs } from './docs.js';
import { Contribution, GroupDispute, GroupFinance, GroupItem, GroupVote, GroupWithdrawal, HistoryRequest } from './models.js';
import { isVerified, verificationHooks, verifiedSet } from './verification.js';

// Group finance (Changa spec 6 to 13). The server decides everything: who may do what, votes,
// limits, balances. A group is a normal chat until:
//   1. its officiating admin is ID-verified by the platform team,
//   2. the admin asks to turn payments on and more than 25% of members allow it (72 hours),
//   3. the platform team approves → money can come in (items),
//   4. members vote in a treasurer and signatories → withdrawals unlock.
// Members only need payments turned on to contribute; only the money roles need ID verification.

const HOUR = 3600_000;
const VOTE_MS = 72 * HOUR; // VOT-02
const ACTIVATION_SHARE = 0.25; // more than 25% must allow
const WITHDRAW_GAP_MS = 30 * 60_000; // MNY-07
const NEW_DESTINATION_DELAY_MS = 24 * HOUR; // MNY-04
const REQUEST_TTL_MS = 72 * HOUR; // MNY-09
const REFUND_NOTICE_MS = 24 * HOUR; // TRM-04
const DOCUMENT_ABOVE = 50_000; // MNY-08
const ITEM_LIMIT = 3; // ITM-02, per type
export const GROUP_FINANCE_UPDATE = 'group-finance:update';

export const GROUP_TYPES = ['church', 'family', 'school', 'welfare', 'business', 'community', 'other'];
export const TERMINATION_REASONS = {
  goal_achieved: 'Goal achieved',
  make_room: 'Make room for another contribution',
  mistake: 'Created by mistake',
  cancelled: 'Cancelled by the beneficiary or organiser',
  dispute: 'Outcome of a dispute',
  other: 'Other',
  target_missed: 'Target missed (all or nothing)', // (set by the server, never chosen)
};
export const DISPUTE_TYPES = {
  change_admin: 'Change officiating admin',
  change_roles: 'Change treasurer or signatory',
  misuse: 'Suspected misuse of funds',
  wrong_withdrawal: 'Wrong or unauthorised withdrawal',
  termination: 'Objection to a termination or refund',
  other: 'Other',
};
/** Every dispute type's label: the ones people choose (DISPUTE_TYPES) and the ones the system opens. */
export const DISPUTE_LABELS = {
  ...DISPUTE_TYPES,
  role_exit: 'Stepping down from a money role',
  role_removal: 'Removing a treasurer or signatory',
  admin_exit: 'The officiating admin leaving',
  member_removal: 'A member was removed',
};
export const OPEN_DISPUTE = ['open', 'needs_info', 'member_vote'];
/** Disputes the system opens when someone steps down, is removed or asks to leave (membership.js). */
export const SYSTEM_DISPUTES = ['role_exit', 'role_removal', 'admin_exit', 'member_removal'];
export const exitHooks = { apply: null, departedMayDispute: null };
export const OPEN_WITHDRAWAL = ['requested', 'waiting', 'executing'];
const ITEM_NAMES = { harambee: 'harambee', chama: 'chama', bill: 'bill split' };

// ---------------------------------------------------------------- helpers

export const sid = (x) => String(idOf(x) ?? x);
export const has = (list, id) => (list || []).some((x) => sid(x) === sid(id));
export const text = (v, min, max, what) => {
  const s = String(v ?? '').trim().replace(/\s+/g, ' ');
  if (s.length < min || s.length > max) throw new HttpError(400, min ? `${what}: ${min} to ${max} characters` : `${what}: up to ${max} characters`);
  return s;
};
const wholeKes = (v, min, max, what) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw new HttpError(400, `${what}: ${money(min)} to ${money(max)}`);
  return n;
};
export const objectId = (v, what = 'id') => {
  if (!mongoose.isValidObjectId(v)) throw new HttpError(400, `Invalid ${what}`);
  return String(v);
};

export async function namesOf(ids) {
  const list = await User.find({ _id: { $in: [...new Set((ids || []).filter(Boolean).map(sid))] } }, 'name username').lean();
  return new Map(list.map((u) => [String(u._id), u.name || u.username || 'Member']));
}

/** The group, if this person is in it. */
export async function groupFor(conversationId, userId) {
  const conv = await Conversation.findById(objectId(conversationId, 'group'));
  if (!conv || conv.type !== 'group') throw new HttpError(404, 'Group not found');
  if (!conv.member(userId)) throw new HttpError(403, 'You’re not in this group');
  return conv;
}

export const memberIds = (conv) => conv.participants.map((p) => sid(p.user));
export const isChatAdmin = (conv, userId) => conv.member(userId)?.role === 'admin';

/** The creator is the officiating admin by default (GRP-01); else the longest-serving admin. */
function defaultOfficiating(conv) {
  if (conv.createdBy && isChatAdmin(conv, conv.createdBy)) return conv.createdBy;
  const admins = conv.participants.filter((p) => p.role === 'admin').sort((a, b) => a.joinedAt - b.joinedAt);
  return admins[0]?.user || null;
}

export async function financeOf(conv) {
  let f = await GroupFinance.findOne({ conversation: conv._id });
  if (!f) {
    try {
      f = await GroupFinance.create({ conversation: conv._id, officiatingAdmin: defaultOfficiating(conv) });
    } catch (e) {
      if (e.code !== 11000) throw e;
      f = await GroupFinance.findOne({ conversation: conv._id });
    }
  }
  return f;
}

export const isOfficiating = (f, userId) => !!f.officiatingAdmin && sid(f.officiatingAdmin) === sid(userId);
export const financeActive = (f) => f.state === 'active_locked' || f.state === 'active';
/**
 * The admin in charge is "acting" until payments are approved AND their ID is verified; only then
 * "officiating". leadTitle 'acting' is stored when they step down (or take over after a leader
 * asked to leave): they stay acting until they hand over or the team decides.
 */
export const leadTitleOf = (f, leadVerified) => (f.leadTitle === 'acting' || !financeActive(f) || !leadVerified ? 'acting' : 'officiating');
export const leadTitle = async (f) => leadTitleOf(f, !!f.officiatingAdmin && (await isVerified(f.officiatingAdmin)));
/** "officiating admin" or "acting admin", for cards. */
export const leadWord = async (f) => `${await leadTitle(f)} admin`;
/** Payments asked for, on, or ever used: the money rules on leaving and roles apply. */
export const financeMatters = (f) => !!f && (f.state !== 'off' || !!f.historyStartedAt);

/** Withdrawals stop while any vote or dispute is open (MNY-06, DSP-03). */
export async function freeze(conversationId) {
  const [votes, disputes] = await Promise.all([
    GroupVote.countDocuments({ conversation: conversationId, status: 'open' }),
    GroupDispute.countDocuments({ conversation: conversationId, status: { $in: OPEN_DISPUTE } }),
  ]);
  return { votes, disputes, frozen: votes + disputes > 0 };
}

/** A Changa card in the chat (server-made, readable by the server, can't be edited: PRV-02/03). */
export async function card(conv, event, words, extra = {}) {
  try {
    const { message } = await createMessage({ conversation: conv, senderId: null, type: 'payment', payment: { kind: 'group', event, text: words.slice(0, 400), currency: 'KES', ...extra } });
    broadcastMessage(message, conv);
  } catch (e) {
    console.error('[group finance] card', e.message);
  }
}

export const notify = (conv) => emitToConversations([String(conv._id ?? conv)], GROUP_FINANCE_UPDATE, { conversationId: String(conv._id ?? conv) });

async function itemBalance(itemId) {
  return balanceOf(ACCOUNTS.item(itemId));
}

export async function potOf(conversationId) {
  const ids = await GroupItem.find({ conversation: conversationId }, '_id').lean();
  if (!ids.length) return 0;
  const r = await MoneyAccount.aggregate([{ $match: { _id: { $in: ids.map((i) => ACCOUNTS.item(i._id)) } } }, { $group: { _id: null, n: { $sum: '$balance' } } }]);
  return r[0]?.n || 0;
}

/** The group wallet: one per group, made when payments are first approved (or on first use). */
export async function walletItemOf(conv, f) {
  const found = await GroupItem.findOne({ conversation: conv._id, type: 'wallet' });
  if (found || !financeActive(f)) return found;
  try {
    return await GroupItem.create({ conversation: conv._id, type: 'wallet', title: 'Group wallet', createdBy: f.officiatingAdmin || conv.createdBy, status: 'active' });
  } catch (e) {
    if (e.code !== 11000) throw e;
    return GroupItem.findOne({ conversation: conv._id, type: 'wallet' });
  }
}

/** Where an item's money goes, in words members see when they pay. */
export function payToText(item) {
  const b = item.beneficiary;
  if (!b) return '';
  const where = b.kind === 'wallet' ? 'the group wallet' : b.kind === 'member' ? `${b.name}’s ChatApp wallet` : `${b.name} (M-Pesa)`;
  if (item.autoTransfer && b.kind !== 'destination') return `${where}, automatically once complete`;
  return b.kind === 'wallet' ? `${where}: the treasurer moves it once complete (the admin in charge agrees)` : `${where}: the treasurer pays it once complete (the admin and signatories approve)`;
}

/** Moves money between two items of the same group (into the group wallet). No fee: it stays in the group. */
async function moveToWallet(conv, item, wallet, amount, { actor, note }) {
  let t;
  await inTransaction(async (session) => {
    [t] = await MoneyTxn.create([{ kind: 'group_move', status: 'completed', user: actor, amount, group: conv._id, item: item._id, note: String(note || '').slice(0, 140), completedAt: new Date() }], { session });
    await post(session, { txn: t._id, type: 'group_move', actor, lines: [{ from: ACCOUNTS.item(item._id), to: ACCOUNTS.item(wallet._id), amount }] });
  });
  return t;
}

/**
 * A complete harambee or bill split set to move its money automatically: into the group wallet
 * (any time), or to a member's ChatApp wallet (not while a dispute or vote is open, the group is
 * paused, or a payout from it is waiting: the sweeper tries again). M-Pesa numbers are always
 * paid by the treasurer with approvals.
 */
export async function settleItem(itemId) {
  const item = await GroupItem.findById(itemId);
  if (!item || !item.autoTransfer || !['completed', 'terminated'].includes(item.status) || item.transfer?.status === 'done' || item.transfer?.status === 'failed') return;
  if (item.status === 'terminated' && item.termination?.reason !== 'goal_achieved') return;
  const conv = await Conversation.findById(item.conversation);
  if (!conv) return;
  const f = await financeOf(conv);
  const b = item.beneficiary || {};
  const balance = await itemBalance(item._id);
  const done = async (set, words) => {
    const r = await GroupItem.updateOne({ _id: item._id, 'transfer.status': { $nin: ['done', 'failed'] } }, { $set: { transfer: { ...set, at: new Date() } } });
    if (r.modifiedCount && words) await card(conv, 'item_transfer', words, { item: String(item._id), ...(set.amount && { amount: set.amount }) });
    notify(conv);
  };
  if (balance <= 0) return done({ status: 'done', amount: 0 });
  // (Never over a finished one: two settles at once, the second finds nothing left.)
  const wait = () => GroupItem.updateOne({ _id: item._id, 'transfer.status': { $nin: ['done', 'failed', 'waiting'] } }, { $set: { transfer: { status: 'waiting', at: new Date() } } });
  if (await GroupWithdrawal.exists({ item: item._id, status: { $in: OPEN_WITHDRAWAL } })) return wait();
  try {
    if (b.kind === 'wallet') {
      const wallet = await walletItemOf(conv, f);
      if (!wallet) return wait();
      const t = await moveToWallet(conv, item, wallet, balance, { actor: item.createdBy, note: `Automatic: ${item.title} complete` });
      return done({ status: 'done', amount: balance, txn: t._id }, `${money(balance)} from ${item.title} moved to the group wallet automatically, as set when it started.`);
    }
    if (b.kind === 'member') {
      if ((await freeze(conv._id)).frozen || memberIds(conv).length < 3) return wait();
      const w = conv.member(b.user) ? await walletOf(b.user) : null;
      if (!w) {
        return done(
          { status: 'failed', note: 'The receiver left the group or turned payments off' },
          `${item.title} couldn’t be paid to ${b.name} automatically: they left the group or turned payments off. ${money(balance)} stays in ${item.title}; the treasurer can pay it out (with approvals) or move it to the group wallet.`
        );
      }
      let t;
      await inTransaction(async (session) => {
        [t] = await MoneyTxn.create([{ kind: 'group_send', status: 'completed', user: item.createdBy, toUser: b.user, amount: balance, group: conv._id, item: item._id, note: `Automatic: ${item.title} complete`.slice(0, 140), completedAt: new Date() }], { session });
        await post(session, { txn: t._id, type: 'group_send', actor: item.createdBy, lines: [{ from: ACCOUNTS.item(item._id), to: ACCOUNTS.user(b.user), amount: balance }] });
      });
      tell(b.user, { received: { amount: balance, group: String(conv._id) } });
      return done({ status: 'done', amount: balance, txn: t._id }, `${money(balance)} from ${item.title} was sent to ${b.name}’s ChatApp wallet automatically, as set when it started.`);
    }
  } catch (e) {
    if (!(e instanceof InsufficientFunds)) console.error('[group finance] settle', String(item._id), e.message);
    return wait();
  }
}

/**
 * The limit on a group's money: until its officiating admin, treasurer and every signatory are
 * chosen and ID-verified, the group pot (all its items together) can hold at most the admin's
 * groupUnverifiedCap (KES 10,000 by default). M-Pesa payments still waiting count against it.
 * → { limited, cap, pot, room (what can still come in; null when not limited), missing: [roles] }
 */
export async function groupLimit(conv, f) {
  const cap = groupUnverifiedCap(await settings());
  const ok = await verifiedSet([f.officiatingAdmin, f.treasurer, ...(f.signatories || [])].filter(Boolean));
  const missing = [];
  if (!f.officiatingAdmin || !ok.has(sid(f.officiatingAdmin))) missing.push('Officiating admin: ID not verified yet');
  if (!f.treasurer) missing.push('Treasurer: not chosen yet');
  else if (!ok.has(sid(f.treasurer))) missing.push('Treasurer: ID not verified');
  const need = (f.request?.signatories || 2) - 1;
  if ((f.signatories || []).length < need) missing.push('Signatories: not chosen yet');
  else if (f.signatories.some((x) => !ok.has(sid(x)))) missing.push('Signatories: not all ID-verified');
  const limited = missing.length > 0;
  if (!limited) return { limited, cap, pot: null, room: null, missing };
  const [pot, waiting] = await Promise.all([
    potOf(conv._id),
    MoneyTxn.aggregate([
      { $match: { group: conv._id, kind: 'contribution', status: 'pending', createdAt: { $gte: new Date(Date.now() - 10 * 60_000) } } },
      { $group: { _id: null, n: { $sum: '$amount' } } },
    ]),
  ]);
  return { limited, cap, pot, room: Math.max(0, cap - pot - (waiting[0]?.n || 0)), missing };
}
const limitText = (l) => `Until its officiating admin, treasurer and signatories are all chosen and ID-verified, this group can hold up to ${money(l.cap)}.`;

// ---------------------------------------------------------------- the view

function itemView(item, { balance, viewerId, officiating, mine, contributors, names }) {
  const v = {
    id: String(item._id),
    type: item.type,
    status: item.status,
    title: item.title,
    balance,
    raised: item.raised || 0,
    contributors: item.contributors || 0,
    createdAt: item.createdAt,
    termination: item.termination ? { reason: TERMINATION_REASONS[item.termination.reason] || item.termination.reason, explanation: item.termination.explanation || '', at: item.termination.at } : null,
    refund: item.refund ? { status: item.refund.status, after: item.refund.after } : null,
    myPaid: mine.reduce((n, c) => n + c.amount, 0),
    myContributions: mine.map((c) => ({ amount: c.amount, visibility: c.visibility, round: c.round ?? null, at: c.createdAt, status: c.status })),
  };
  // VIS-03/04: public names for all; "only admin knows" for the admin in charge; anonymous for nobody.
  const listOf = (list) =>
    list.map((c) => {
      const self = sid(c.user) === sid(viewerId);
      const show = c.visibility === 'public' || (c.visibility === 'admin_only' && officiating) || self;
      return { name: show ? names.get(sid(c.user)) || 'Member' : c.visibility === 'anonymous' ? 'Anonymous' : 'Someone', amount: show || c.visibility === 'public' ? c.amount : null, visibility: c.visibility, self, at: c.createdAt };
    });
  if (item.type === 'harambee' || item.type === 'bill') {
    Object.assign(v, {
      beneficiary: item.beneficiary ? { kind: item.beneficiary.kind, name: item.beneficiary.kind === 'wallet' ? 'Group wallet' : item.beneficiary.name, user: item.beneficiary.user ? String(item.beneficiary.user) : null } : null,
      autoTransfer: !!item.autoTransfer,
      payTo: payToText(item), // where the money goes, as members see it before paying
      transfer: item.transfer ? { status: item.transfer.status, amount: item.transfer.amount || 0, at: item.transfer.at, note: item.transfer.note || '' } : null,
    });
  }
  if (item.type === 'wallet') v.contributorList = listOf(contributors.slice(0, 30));
  if (item.type === 'harambee') {
    Object.assign(v, {
      purpose: item.purpose,
      target: item.target,
      deadline: item.deadline,
      mode: item.mode,
      contributorList: listOf(contributors),
    });
  }
  if (item.type === 'chama') {
    const round = item.round ?? 0;
    const paidThisRound = new Set(contributors.filter((c) => (c.round ?? -1) === round).map((c) => sid(c.user)));
    Object.assign(v, {
      amount: item.amount,
      frequency: item.frequency,
      orderMethod: item.orderMethod,
      members: (item.members || []).map((m, i) => ({ id: sid(m), name: names.get(sid(m)) || 'Member', accepted: has(item.accepted, m), paid: paidThisRound.has(sid(m)), receivesRound: i + 1 })),
      round: item.status === 'pending' ? null : round + 1,
      rounds: (item.members || []).length,
      recipient: item.status === 'active' ? { id: sid(item.members[round]), name: names.get(sid(item.members[round])) || 'Member' } : null,
      iAmMember: has(item.members, viewerId),
      iAccepted: has(item.accepted, viewerId),
      iPaidThisRound: paidThisRound.has(sid(viewerId)),
    });
  }
  if (item.type === 'bill') {
    const paid = new Set(contributors.filter((c) => !c.shared).map((c) => sid(c.user)));
    Object.assign(v, {
      total: item.total,
      share: item.share,
      rounding: item.rounding,
      participants: (item.participants || []).map((p) => ({ id: sid(p), name: names.get(sid(p)) || 'Member', paid: paid.has(sid(p)) })),
      iOwe: has(item.participants, viewerId) && !paid.has(sid(viewerId)),
      openBalance: item.openBalance || 0, // unpaid shares of people who left: anyone can pay towards it
    });
  }
  return v;
}

/** Everything the group's money screen shows, cut to what this person may see (spec 4.1, 13). */
export async function financeView(conv, userId) {
  const f = await financeOf(conv);
  const me = conv.member(userId);
  const ids = memberIds(conv);
  const officiating = isOfficiating(f, userId);
  const groupWallet = await walletItemOf(conv, f);
  const [wallet, verified, fz, items, votes, withdrawals, disputes, historyReq] = await Promise.all([
    walletOf(userId),
    verifiedSet([userId, f.officiatingAdmin, f.treasurer, ...f.signatories].filter(Boolean)),
    freeze(conv._id),
    GroupItem.find({ conversation: conv._id, type: { $ne: 'wallet' } })
      .sort({ createdAt: -1 })
      .limit(60)
      .lean()
      .then((list) => (groupWallet ? [groupWallet.toObject(), ...list] : list)),
    GroupVote.find({ conversation: conv._id, $or: [{ status: 'open' }, { 'result.at': { $gte: new Date(Date.now() - 7 * 24 * HOUR) } }] }).sort({ createdAt: -1 }).limit(20).lean(),
    GroupWithdrawal.find({ conversation: conv._id }).sort({ createdAt: -1 }).limit(20).lean(),
    GroupDispute.find({ conversation: conv._id, $or: [{ status: { $in: OPEN_DISPUTE } }, { raisedBy: userId }] }).sort({ createdAt: -1 }).limit(10).lean(),
    HistoryRequest.findOne({ conversation: conv._id, user: userId }).sort({ createdAt: -1 }).lean(),
  ]);
  // HIS-01: someone who joined after the money history began sees only what happened since,
  // unless the officiating admin let them see more.
  const joinedLate = f.historyStartedAt && me?.joinedAt > f.historyStartedAt;
  const historyFrom = joinedLate && historyReq?.status !== 'approved' ? me.joinedAt : null;

  const itemIds = items.map((i) => i._id);
  const [contribs, balances] = await Promise.all([
    Contribution.find({ item: { $in: itemIds }, status: { $in: ['completed', 'refunded'] } }).sort({ createdAt: -1 }).lean(),
    MoneyAccount.find({ _id: { $in: itemIds.map((i) => ACCOUNTS.item(i)) } }).lean(),
  ]);
  const balanceMap = new Map(balances.map((b) => [b._id, b.balance]));
  const names = await namesOf([
    ...ids,
    f.officiatingAdmin,
    f.treasurer,
    ...f.signatories,
    ...(f.proposal?.signatories || []),
    f.proposal?.treasurer,
    ...contribs.map((c) => c.user),
    ...withdrawals.flatMap((w) => [w.requestedBy, w.destination?.user, ...w.approvals.map((a) => a.user)]),
    ...votes.map((v) => v.subject?.user),
    ...items.flatMap((i) => [...(i.members || []), ...(i.participants || [])]),
    f.handover?.to,
    f.handover?.by,
    ...disputes.flatMap((d) => [d.subject?.user, d.raisedBy, ...(d.responses || []).map((x) => x.user)]),
  ]);
  const person = (id) => (id ? { id: sid(id), name: names.get(sid(id)) || 'Member', verified: verified.has(sid(id)) } : null);

  const visibleItems = items.filter((i) => ['pending', 'active'].includes(i.status) || !historyFrom || i.createdAt >= historyFrom);
  const itemsOut = visibleItems.map((i) => {
    const mine = contribs.filter((c) => sid(c.item) === sid(i._id) && sid(c.user) === sid(userId));
    const list = contribs.filter((c) => sid(c.item) === sid(i._id) && (!historyFrom || c.createdAt >= historyFrom || ['pending', 'active'].includes(i.status)));
    return itemView(i, { balance: balanceMap.get(ACCOUNTS.item(i._id)) || 0, viewerId: userId, officiating, mine, contributors: list, names });
  });

  const roleOf = (id) => (sid(id) === sid(f.treasurer) ? 'treasurer' : has(f.signatories, id) ? 'signatory' : null);
  const openWithdrawal = withdrawals.find((w) => OPEN_WITHDRAWAL.includes(w.status) && w.destination.kind !== 'wallet');
  const canRequest = [];
  if (f.state !== 'active') canRequest.push(f.state === 'active_locked' ? 'Withdrawals unlock when the treasurer and signatories are approved' : 'Group payments aren’t on yet');
  if (ids.length < 3) canRequest.push('Payments paused: a group needs at least 3 members');
  if (fz.frozen) canRequest.push(fz.disputes ? 'Paused while a dispute is open' : 'Paused while a vote is open');
  if (openWithdrawal) canRequest.push('Another request is still open');
  const gapUntil = f.lastWithdrawalAt ? new Date(+f.lastWithdrawalAt + WITHDRAW_GAP_MS) : null;
  if (gapUntil && gapUntil > new Date()) canRequest.push(`The next request can be made after ${gapUntil.toLocaleTimeString('en-KE', { timeZone: 'Africa/Nairobi', hour: '2-digit', minute: '2-digit' })}`);

  return {
    conversationId: String(conv._id),
    state: f.state,
    memberCount: ids.length,
    paused: ids.length < 3,
    frozen: fz.frozen,
    openDisputes: fz.disputes,
    officiatingAdmin: person(f.officiatingAdmin),
    leadTitle: leadTitleOf(f, !!f.officiatingAdmin && verified.has(sid(f.officiatingAdmin))), // acting | officiating (verified)
    handover:
      f.handover && f.handover.expiresAt > new Date()
        ? (() => {
            const needed = conv.participants.filter((p) => p.role === 'admin' && sid(p.user) !== sid(f.handover.by)).map((p) => sid(p.user));
            return {
              to: person(f.handover.to),
              by: person(f.handover.by),
              needed: needed.map((id) => ({ ...person(id), accepted: has(f.handover.accepted, id) })),
              canAccept: needed.includes(sid(userId)) && !has(f.handover.accepted, userId),
              expiresAt: f.handover.expiresAt,
            };
          })()
        : null,
    treasurer: person(f.treasurer),
    signatories: f.signatories.map(person),
    rolesState: f.rolesState,
    proposal: f.proposal?.treasurer ? { treasurer: person(f.proposal.treasurer), signatories: f.proposal.signatories.map(person), at: f.proposal.at } : null,
    request: f.request?.submittedAt
      ? {
          groupType: f.request.groupType,
          purpose: f.request.purpose,
          signatories: f.request.signatories,
          threshold: f.request.threshold,
          statement: f.request.statement || '',
          submittedAt: f.request.submittedAt,
        }
      : null,
    destinations: f.destinations.map((d) => ({ id: String(d._id), phone: d.phone, accountName: d.accountName, label: d.label || '' })),
    review: f.review?.decision === 'reject' && f.state === 'off' ? { note: f.review.note, at: f.review.at } : null,
    pot: itemsOut.reduce((n, i) => n + i.balance, 0),
    wallet: itemsOut.find((i) => i.type === 'wallet') || null, // the group wallet (once payments are on)
    items: itemsOut.filter((i) => i.type !== 'wallet'),
    activeCount: items.filter((i) => i.type !== 'wallet' && (i.status === 'active' || i.status === 'pending')).length,
    votes: votes.map((v) => ({
      id: String(v._id),
      type: v.type,
      title: v.title,
      status: v.status,
      subject: v.subject?.user ? { user: person(v.subject.user), role: v.subject.role } : null,
      threshold: v.threshold,
      eligibleCount: v.eligible.length,
      allow: v.responses.filter((r) => r.response === 'allow').length,
      disallow: v.responses.filter((r) => r.response === 'disallow').length,
      closesAt: v.closesAt,
      canVote: v.status === 'open' && has(v.eligible, userId),
      myResponse: v.responses.find((r) => sid(r.user) === sid(userId))?.response || null,
      result: v.result || null,
    })),
    withdrawals: withdrawals
      .filter((w) => OPEN_WITHDRAWAL.includes(w.status) || !historyFrom || w.createdAt >= historyFrom)
      .map((w) => ({
        id: String(w._id),
        item: String(w.item),
        move: w.destination.kind === 'wallet', // into the group wallet (treasurer and the admin in charge only)
        amount: w.amount,
        fee: w.fee || 0,
        destination: { kind: w.destination.kind, name: w.destination.kind === 'member' ? names.get(sid(w.destination.user)) || 'Member' : w.destination.name, phone: w.destination.phone ? `${w.destination.phone.slice(0, 7)}•••${w.destination.phone.slice(-2)}` : null, registered: w.destination.registered !== false },
        reason: w.reason,
        status: w.status,
        requestedBy: person(w.requestedBy),
        approvers: w.approvers.map((a) => ({ ...person(a), decision: w.approvals.find((x) => sid(x.user) === sid(a))?.decision || null })),
        canDecide: w.status === 'requested' && has(w.approvers, userId) && !w.approvals.some((x) => sid(x.user) === sid(userId)),
        executeAfter: w.executeAfter || null,
        expiresAt: w.expiresAt,
        resultNote: w.resultNote || '',
        createdAt: w.createdAt,
      })),
    disputes: disputes.map((d) => ({
      id: String(d._id),
      type: d.type,
      typeLabel: DISPUTE_LABELS[d.type],
      status: d.status,
      mine: sid(d.raisedBy) === sid(userId),
      raisedBy: person(d.raisedBy),
      about: d.subject?.user ? { ...person(d.subject.user), role: d.subject.role || null, leaveGroup: !!d.subject.leaveGroup } : null,
      description: d.description,
      responses: (d.responses || []).map((x) => ({ user: person(x.user), text: x.text, documents: (x.documents || []).length, at: x.at })),
      // the people involved add their side: whoever raised it, who it's about, the admin in charge
      canRespond: OPEN_DISPUTE.includes(d.status) && (sid(d.raisedBy) === sid(userId) || sid(d.subject?.user) === sid(userId) || officiating),
      dueAt: d.dueAt || null,
      createdAt: d.createdAt,
      resolution: d.resolution ? { outcome: d.resolution.outcome, note: d.resolution.note } : null,
    })),
    history: { limitedFrom: historyFrom, request: historyReq ? { status: historyReq.status, at: historyReq.createdAt } : null },
    historyRequests: officiating ? (await HistoryRequest.find({ conversation: conv._id, status: 'pending' }).lean()).map((h) => ({ id: String(h._id), user: person(h.user), reason: h.reason || '', at: h.createdAt })) : [],
    withdrawalBlockers: canRequest,
    unverifiedCap: groupUnverifiedCap(await settings()),
    // Some approver isn't ID-verified yet: payouts (amount + fee) can't go above unverifiedCap.
    payoutsLimited: [f.treasurer, f.officiatingAdmin, ...f.signatories].filter(Boolean).some((a) => !verified.has(sid(a))),
    limit: financeActive(f) || f.state !== 'off' ? await (async () => { const l = await groupLimit(conv, f); return { ...l, text: l.limited ? limitText(l) : '' }; })() : null,
    limits: { itemsPerType: ITEM_LIMIT, documentAbove: DOCUMENT_ABOVE },
    me: {
      id: sid(userId),
      optedIn: !!wallet,
      verified: verified.has(sid(userId)),
      isOfficiating: officiating, // the admin in charge (acting or officiating)
      isAdmin: me?.role === 'admin',
      // an open request of mine to step down or leave (with the ChatApp team)
      exitPending: disputes.some((d) => ['role_exit', 'admin_exit'].includes(d.type) && sid(d.subject?.user) === sid(userId) && OPEN_DISPUTE.includes(d.status)),
      role: roleOf(userId),
      // Move a harambee's or bill's money into the group wallet: the treasurer or the admin in charge
      // asks, the other agrees (both must be in place).
      canMove: financeActive(f) && !!f.treasurer && !!f.officiatingAdmin && (officiating || sid(f.treasurer) === sid(userId)),
    },
    members: await (async () => {
      const [wallets, ok] = await Promise.all([Wallet.find({ user: { $in: ids }, status: 'active' }, 'user').lean(), verifiedSet(ids)]);
      const on = new Set(wallets.map((w) => String(w.user)));
      return conv.participants.map((p) => ({ id: sid(p.user), name: names.get(sid(p.user)) || 'Member', admin: p.role === 'admin', optedIn: on.has(sid(p.user)), verified: ok.has(sid(p.user)) }));
    })(),
  };
}

// ---------------------------------------------------------------- votes (spec 10)

export async function openVote(conv, { type, subject, title, threshold, exclude = [] }) {
  const eligible = memberIds(conv).filter((id) => !exclude.some((x) => sid(x) === id));
  if (!eligible.length) throw new HttpError(409, 'There’s nobody who can vote on this');
  return GroupVote.create({ conversation: conv._id, type, subject, title, threshold, eligible, closesAt: new Date(Date.now() + VOTE_MS) });
}

/** Allow, disallow or cancel (VOT-03). Cancel takes back an earlier vote. */
export async function respondVote(userId, voteId, response) {
  const vote = await GroupVote.findById(objectId(voteId, 'vote'));
  if (!vote) throw new HttpError(404, 'Vote not found');
  const conv = await groupFor(vote.conversation, userId);
  if (vote.status !== 'open') throw new HttpError(409, 'This vote has closed');
  if (vote.closesAt < new Date()) {
    await closeVote(vote, 'expired');
    throw new HttpError(409, 'This vote has closed');
  }
  if (!has(vote.eligible, userId)) throw new HttpError(403, vote.subject?.user && sid(vote.subject.user) === sid(userId) ? 'You can’t vote for yourself' : 'You can’t vote on this');
  if (!['allow', 'disallow', 'cancel'].includes(response)) throw new HttpError(400, 'Choose Allow, Disallow or Cancel');
  await GroupVote.updateOne({ _id: vote._id, status: 'open' }, { $pull: { responses: { user: new mongoose.Types.ObjectId(sid(userId)) } } });
  if (response !== 'cancel') await GroupVote.updateOne({ _id: vote._id, status: 'open' }, { $push: { responses: { user: userId, response, at: new Date() } } });
  const fresh = await GroupVote.findById(vote._id);
  const allow = fresh.responses.filter((r) => r.response === 'allow').length;
  if (allow / fresh.eligible.length > fresh.threshold) await closeVote(fresh, 'passed');
  notify(conv);
  return { ok: true };
}

const pct = (n) => `${Math.round(n * 100)}%`;

/** Ends a vote and does what it decided. Only acts once (the status changes atomically). */
async function closeVote(vote, status) {
  const allow = vote.responses.filter((r) => r.response === 'allow').length;
  const disallow = vote.responses.filter((r) => r.response === 'disallow').length;
  const result = { allow, disallow, eligible: vote.eligible.length, percent: Math.round((allow / vote.eligible.length) * 1000) / 10, at: new Date() };
  const r = await GroupVote.updateOne({ _id: vote._id, status: 'open' }, { $set: { status, result } });
  if (!r.modifiedCount) return;
  const conv = await Conversation.findById(vote.conversation);
  if (!conv) return;
  const f = await financeOf(conv);
  const passed = status === 'passed';
  const tally = `${allow} of ${vote.eligible.length} allowed (${pct(allow / vote.eligible.length)}; needed more than ${pct(vote.threshold)})`;

  if (vote.type === 'activation') {
    await GroupFinance.updateOne({ _id: f._id, state: 'member_vote' }, { $set: { state: passed ? 'platform_review' : 'off' } });
    await card(conv, 'vote_result', passed ? `Members allowed group payments: ${tally}. The ChatApp team will review the request.` : `The vote on group payments ${status === 'expired' ? 'expired' : 'failed'}: ${tally}. Payments stay off.`);
  }

  if (vote.type === 'role') {
    const { user, role } = vote.subject;
    const names = await namesOf([user]);
    if (passed) {
      const others = await GroupVote.find({ _id: { $in: f.proposal?.votes || [] } }, 'status').lean();
      const all = others.length && others.every((v) => v.status === 'passed' || String(v._id) === String(vote._id));
      await card(conv, 'vote_result', `${names.get(sid(user))} was approved as ${role}: ${tally}.`);
      if (all && f.proposal) {
        await GroupFinance.updateOne(
          { _id: f._id },
          {
            $set: {
              treasurer: f.proposal.treasurer || f.treasurer,
              signatories: [...f.signatories, ...(f.proposal.signatories || []).filter((x) => !has(f.signatories, x))],
              rolesState: 'done',
              state: f.state === 'active_locked' && (f.proposal.treasurer || f.treasurer) ? 'active' : f.state,
            },
            $unset: { proposal: 1 },
          }
        );
        await card(conv, 'roles_approved', 'The treasurer and signatories are approved. Withdrawals are now possible, with the officiating admin’s and signatories’ approval.');
      }
    } else {
      // One nominee failed: the whole proposal ends (VOT-02: back to "roles not set").
      await GroupVote.updateMany({ _id: { $in: f.proposal?.votes || [] }, status: 'open' }, { $set: { status: 'cancelled', result: { ...result, at: new Date() } } });
      await GroupFinance.updateOne({ _id: f._id }, { $set: { rolesState: f.treasurer ? 'done' : 'none' }, $unset: { proposal: 1 } });
      await card(conv, 'vote_result', `${names.get(sid(user))} was not approved as ${role} (${tally}). The officiating admin can propose the roles again.`);
    }
  }

  if (vote.type === 'dispute') {
    const d = await GroupDispute.findById(vote.subject?.dispute);
    if (d && d.status === 'member_vote') {
      if (passed && vote.subject.action) await applyDisputeAction(conv, vote.subject.action);
      await GroupDispute.updateOne({ _id: d._id }, { $set: { status: 'resolved', resolution: { outcome: passed ? 'vote_passed' : 'vote_failed', note: tally, action: passed ? vote.subject.action : undefined, at: new Date() } } });
      await card(conv, 'dispute_result', `Dispute vote (${DISPUTE_LABELS[d.type]}): ${passed ? 'passed' : 'did not pass'}. ${tally}.`);
      await resumeHeldRefunds(conv._id);
    }
  }
  notify(conv);
}

// ---------------------------------------------------------------- activation (6.3, 12.3)

export async function requestFinance(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (!isOfficiating(f, userId)) throw new HttpError(403, 'Only the officiating admin can turn on group payments');
  if (f.state !== 'off') throw new HttpError(409, 'Group payments are already requested or on');
  const wallet = await requireWallet(userId);
  // (No ID needed to start: until the money roles are all verified the group can hold only a limited amount, see groupLimit.)
  const members = memberIds(conv);
  if (members.length < 3) throw new HttpError(409, 'A group needs at least 3 members to turn on payments'); // GRP-07

  const groupType = String(b.groupType || '');
  if (!GROUP_TYPES.includes(groupType)) throw new HttpError(400, 'Choose the type of group');
  const purpose = text(b.purpose, 20, 500, 'Group purpose');
  const sourceOfFunds = text(b.sourceOfFunds, 20, 300, 'Where the money comes from');
  let registrationDoc;
  if (b.registered) {
    if (!b.registrationDoc) throw new HttpError(400, 'A registered group must add its registration document');
    registrationDoc = (await ownDocs(userId, [b.registrationDoc], 'registration'))[0];
  }
  const signatories = Number(b.signatories);
  if (!Number.isInteger(signatories) || signatories < 2 || signatories > 5) throw new HttpError(400, 'Choose 2 to 5 signatories (including you)');
  if (signatories + 1 > members.length) throw new HttpError(400, `This group has ${members.length} members: with a treasurer, at most ${members.length - 1} signatories`);
  const threshold = Number(b.threshold);
  if (!Number.isInteger(threshold) || threshold < 51 || threshold > 90) throw new HttpError(400, 'The voting threshold must be above 50% and at most 90%');
  const statement = String(b.statement || '').trim().slice(0, 500);
  const destinations = (Array.isArray(b.destinations) ? b.destinations : []).slice(0, 5).map((d, i) => {
    const phone = kenyan(d.phone);
    if (!phone) throw new HttpError(400, `Withdrawal number ${i + 1}: enter a Safaricom number`);
    return { type: 'mpesa', phone, accountName: text(d.accountName, 2, 80, `Withdrawal number ${i + 1}: account name`), label: String(d.label || '').trim().slice(0, 60) };
  });
  if (!destinations.length) throw new HttpError(400, 'Add at least one withdrawal number');
  const typedName = String(b.typedName || '').trim().replace(/\s+/g, ' ');
  if (b.agree !== true || typedName.toLowerCase() !== wallet.fullName.toLowerCase()) throw new HttpError(400, `Tick the box and type your name (${wallet.fullName}) to sign the group agreement`);

  const vote = await openVote(conv, { type: 'activation', title: 'Turn on group payments', threshold: ACTIVATION_SHARE, exclude: [userId] });
  const r = await GroupFinance.updateOne(
    { _id: f._id, state: 'off' },
    {
      $set: {
        state: 'member_vote',
        request: { groupType, purpose, sourceOfFunds, registrationDoc, signatories, threshold: threshold / 100, statement, agreement: { typedName, version: '1.0', at: new Date() }, submittedAt: new Date(), vote: vote._id },
        destinations,
      },
      $unset: { review: 1 },
    }
  );
  if (!r.modifiedCount) {
    await GroupVote.deleteOne({ _id: vote._id });
    throw new HttpError(409, 'Group payments are already requested');
  }
  const names = await namesOf([userId]);
  const lim = await groupLimit(conv, await financeOf(conv));
  await card(conv, 'finance_requested', `${names.get(sid(userId))} (acting admin) asked to turn on group payments. Open the vote to Allow or Disallow. It closes in 72 hours and needs more than 25% of members to allow.${lim.limited ? ` ${limitText(lim)}` : ''}`);
  notify(conv);
  return financeView(conv, userId);
}

/** Platform decision after the member vote (step 4). */
export async function reviewFinance(staffId, conversationId, { decision, note }) {
  const conv = await Conversation.findById(objectId(conversationId, 'group'));
  if (!conv) throw new HttpError(404, 'Group not found');
  const f = await financeOf(conv);
  if (f.state !== 'platform_review') throw new HttpError(409, 'This group isn’t waiting for review');
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'Approve or reject');
  const why = String(note || '').trim().slice(0, 300);
  if (decision === 'reject' && why.length < 5) throw new HttpError(400, 'Give a reason the group will see (at least 5 characters)');
  const approve = decision === 'approve';
  await GroupFinance.updateOne(
    { _id: f._id, state: 'platform_review' },
    { $set: { state: approve ? 'active_locked' : 'off', review: { by: staffId, at: new Date(), decision, note: why }, ...(approve && !f.historyStartedAt && { historyStartedAt: new Date() }) } }
  );
  const fresh = await financeOf(conv);
  if (approve) await walletItemOf(conv, fresh);
  const lim = approve ? await groupLimit(conv, fresh) : null;
  const word = await leadWord(fresh);
  const verifiedLead = word === 'officiating admin';
  await card(
    conv,
    'platform_review',
    approve
      ? `The ChatApp team approved group payments. Members can now send money to the group wallet, and the ${word} can start harambees, chamas and bill splits.${verifiedLead ? '' : ' They become the officiating admin once their ID is verified.'} ${lim.limited ? limitText(lim) : 'Withdrawals unlock once a treasurer and signatories are voted in.'}`
      : `The ChatApp team didn’t approve group payments: ${why}. The ${word} can fix this and ask again.`
  );
  if (f.officiatingAdmin) emitToUser(f.officiatingAdmin, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id) });
  notify(conv);
}

// ---------------------------------------------------------------- roles (6.3 step 6, 12.4)

export async function proposeRoles(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (!isOfficiating(f, userId)) throw new HttpError(403, 'Only the officiating admin can propose the treasurer and signatories');
if (!financeActive(f)) throw new HttpError(409, 'Group payments must be approved first');
  if (f.rolesState === 'voting') throw new HttpError(409, 'A role vote is already under way');
  const members = memberIds(conv);
  // Only the empty places: the first time all of them, later whoever stepped down or was removed.
  const needTreasurer = !f.treasurer;
  const need = Math.max(0, (f.request?.signatories || 2) - 1 - f.signatories.length);
  if (!needTreasurer && !need) throw new HttpError(409, 'The treasurer and every signatory are in place. To change one, they step down or are removed (it goes to the ChatApp team).');
  const treasurer = needTreasurer ? objectId(b.treasurer, 'treasurer') : null;
  const signatories = [...new Set((b.signatories || []).map((x) => objectId(x, 'signatory')))];
  if (treasurer && sid(treasurer) === sid(userId)) throw new HttpError(400, 'You can’t be the treasurer: the treasurer must not be an admin'); // AT-08
  if (signatories.length !== need) throw new HttpError(400, need ? `Choose exactly ${need} signator${need === 1 ? 'y' : 'ies'} (you count as one)` : 'No signatory place is empty');
  if (treasurer && signatories.includes(treasurer)) throw new HttpError(400, 'The treasurer can’t also be a signatory'); // AT-09, GRP-10
  if (treasurer && has(f.signatories, treasurer)) throw new HttpError(400, 'That person is already a signatory: one person can’t be both treasurer and signatory');
  if (signatories.includes(sid(userId))) throw new HttpError(400, 'You’re already a signatory as officiating admin');
  if (signatories.some((x) => has(f.signatories, x) || sid(f.treasurer) === x)) throw new HttpError(400, 'Choose someone who doesn’t already have a money role');
  for (const id of [treasurer, ...signatories].filter(Boolean)) if (!members.includes(id)) throw new HttpError(400, 'Everyone you choose must be in the group');
  if (treasurer && isChatAdmin(conv, treasurer)) throw new HttpError(400, 'The treasurer must not be an admin of the group');
  const names = await namesOf([treasurer, ...signatories, userId].filter(Boolean));
  for (const id of [treasurer, ...signatories].filter(Boolean)) {
    if (!(await walletOf(id))) throw new HttpError(400, `${names.get(id)} hasn’t turned on payments yet`);
    // ID verification can come later for everyone: until they verify, the group stays limited and
    // they can ask for or approve only payouts within the limit.
  }
  const threshold = f.request?.threshold || 0.51;
  const votes = [];
  for (const [id, role] of [...(treasurer ? [[treasurer, 'treasurer']] : []), ...signatories.map((s) => [s, 'signatory'])]) {
    votes.push(await openVote(conv, { type: 'role', subject: { user: new mongoose.Types.ObjectId(id), role }, title: `${names.get(id)} as ${role}`, threshold, exclude: [userId, id] }));
  }
  const r = await GroupFinance.updateOne(
    { _id: f._id, rolesState: 'none' },
    { $set: { rolesState: 'voting', proposal: { treasurer, signatories, reason: String(b.reason || '').trim().slice(0, 300), at: new Date(), votes: votes.map((v) => v._id) } } }
  );
  if (!r.modifiedCount) {
    await GroupVote.deleteMany({ _id: { $in: votes.map((v) => v._id) } });
    throw new HttpError(409, 'A role vote is already under way');
  }
  await card(
    conv,
    'roles_proposed',
    `${names.get(sid(userId))} proposed ${names.get(treasurer)} as treasurer and ${signatories.map((s) => names.get(s)).join(', ')} as signator${need === 1 ? 'y' : 'ies'}. Members vote on each one (more than ${pct(threshold)} must allow; nobody votes for themselves).`
  );
  notify(conv);
  return financeView(conv, userId);
}

// ---------------------------------------------------------------- items (spec 7, 12.5)

export async function createItem(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (!isOfficiating(f, userId)) throw new HttpError(403, 'Only the officiating admin can start a harambee, chama or bill split'); // ITM-01, AT-12
  if (!financeActive(f)) throw new HttpError(409, 'Group payments must be on first');
  if (memberIds(conv).length < 3) throw new HttpError(409, 'Payments paused: a group needs at least 3 members');
  const type = b.type;
  if (!ITEM_NAMES[type]) throw new HttpError(400, 'Choose harambee, chama or bill split');
  const active = await GroupItem.countDocuments({ conversation: conv._id, type, status: { $in: ['pending', 'active'] } });
  if (active >= ITEM_LIMIT) throw new HttpError(409, `You can have up to ${ITEM_LIMIT} active ${ITEM_NAMES[type]}s in this chat. Finish one or terminate one to start another.`); // ITM-03
  const members = memberIds(conv);
  const names = await namesOf(members);
  const optedIn = async (ids) => {
    for (const id of ids) if (!(await walletOf(id))) throw new HttpError(400, `${names.get(id)} hasn’t turned on payments yet`);
  };
  const title = text(b.title, 3, 50, 'Title');
  const doc = { conversation: conv._id, type, title, createdBy: userId };

  if (type === 'harambee') {
    doc.purpose = text(b.purpose, 5, 300, 'Purpose');
    doc.target = wholeKes(b.target, 1000, 10_000_000, 'Target');
    const days = Number(b.days);
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new HttpError(400, 'The deadline must be 1 to 90 days away');
    doc.deadline = new Date(Date.now() + days * 24 * HOUR);
    doc.mode = b.mode === 'all_or_nothing' ? 'all_or_nothing' : 'keep';
    const ben = b.beneficiary || {};
    if (ben.kind === 'member') {
      const id = objectId(ben.user, 'beneficiary');
      if (!members.includes(id)) throw new HttpError(400, 'The beneficiary must be in the group');
      await optedIn([id]);
      const w = await walletOf(id);
      doc.beneficiary = { kind: 'member', user: id, name: w.fullName };
    } else if (ben.kind === 'destination') {
      const d = f.destinations.id(ben.destination);
      if (!d) throw new HttpError(400, 'Choose one of the group’s registered withdrawal numbers');
      doc.beneficiary = { kind: 'destination', destination: d._id, name: d.accountName };
    } else if (ben.kind !== 'wallet') throw new HttpError(400, 'Choose where the money goes');
  }
  if (type === 'harambee' || type === 'bill') {
    // Where the money goes: the group wallet by default (always for a bill unless chosen otherwise).
    const ben = b.beneficiary || {};
    if (type === 'bill') {
      if (ben.kind === 'member') {
        const id = objectId(ben.user, 'receiver');
        if (!members.includes(id)) throw new HttpError(400, 'The receiver must be in the group');
        await optedIn([id]);
        doc.beneficiary = { kind: 'member', user: id, name: (await walletOf(id)).fullName };
      } else if (ben.kind === 'destination') {
        const d = f.destinations.id(ben.destination);
        if (!d) throw new HttpError(400, 'Choose one of the group’s registered withdrawal numbers');
        doc.beneficiary = { kind: 'destination', destination: d._id, name: d.accountName };
      }
    }
    if (!doc.beneficiary) doc.beneficiary = { kind: 'wallet', name: 'Group wallet' };
    // Automatic only to ChatApp wallets (the group's or a member's); a bill to the group wallet is automatic unless turned off.
    doc.autoTransfer = doc.beneficiary.kind !== 'destination' && (b.autoTransfer === true || (b.autoTransfer === undefined && type === 'bill' && doc.beneficiary.kind === 'wallet'));
  }
  if (type === 'chama') {
    doc.amount = wholeKes(b.amount, 100, 1_000_000, 'Contribution');
    doc.frequency = b.frequency === 'monthly' ? 'monthly' : 'weekly';
    const list = [...new Set((b.members || []).map((x) => objectId(x, 'member')))];
    if (list.length < 3) throw new HttpError(400, 'A chama needs at least 3 members');
    for (const id of list) if (!members.includes(id)) throw new HttpError(400, 'Chama members must be in the group');
    await optedIn(list);
    doc.members = list;
    doc.accepted = list.includes(sid(userId)) ? [userId] : [];
    doc.orderMethod = b.orderMethod === 'random' ? 'random' : 'fixed';
    doc.status = 'pending';
  }
  if (type === 'bill') {
    doc.total = wholeKes(b.total, 10, 1_000_000, 'Total');
    const list = [...new Set((b.participants || []).map((x) => objectId(x, 'participant')))];
    if (!list.length) throw new HttpError(400, 'Choose who shares the bill');
    for (const id of list) if (!members.includes(id)) throw new HttpError(400, 'Everyone sharing the bill must be in the group');
    await optedIn(list);
    doc.participants = list;
    doc.share = Math.ceil(doc.total / list.length);
    doc.rounding = doc.share * list.length - doc.total;
  }
  const item = await GroupItem.create(doc);
  const who = names.get(sid(userId)) || 'The officiating admin';
  const line = {
    harambee: () => `${who} started a harambee: ${title}. Target ${money(doc.target)} by ${doc.deadline.toLocaleDateString('en-KE', { timeZone: 'Africa/Nairobi', day: 'numeric', month: 'short' })}${doc.mode === 'all_or_nothing' ? ' (all or nothing: refunds if the target is missed)' : ''}. The money goes to ${payToText(doc)}.`,
    chama: () => `${who} started a chama: ${title}. ${money(doc.amount)} ${doc.frequency} from ${doc.members?.length} members. Every member must accept before it starts.`,
    bill: () => `${who} split a bill: ${title}, ${money(doc.total)}. Each share is ${money(doc.share)}${doc.rounding ? ` (rounded up by ${money(doc.rounding)} in total)` : ''}. The money goes to ${payToText(doc)}.`,
  }[type]();
  await card(conv, 'item_created', line, { item: String(item._id), amount: doc.target || doc.amount || doc.total });
  notify(conv);
  return item;
}

/** Every chama member accepts before it starts; then the payout order is fixed (or drawn). */
export async function acceptChama(userId, itemId) {
  const item = await GroupItem.findById(objectId(itemId, 'item'));
  if (!item || item.type !== 'chama') throw new HttpError(404, 'Chama not found');
  const conv = await groupFor(item.conversation, userId);
  if (item.status !== 'pending') throw new HttpError(409, 'This chama has already started');
  if (!has(item.members, userId)) throw new HttpError(403, 'You’re not a member of this chama');
  await requireWallet(userId);
  await GroupItem.updateOne({ _id: item._id, status: 'pending' }, { $addToSet: { accepted: userId } });
  const fresh = await GroupItem.findById(item._id);
  const names = await namesOf([userId, ...fresh.members]);
  if (fresh.members.every((m) => has(fresh.accepted, m))) {
    let order = fresh.members.map(sid);
    let seed;
    if (fresh.orderMethod === 'random') {
      seed = crypto.randomBytes(16).toString('hex');
      // Deterministic from the recorded seed, so anyone can re-check the draw.
      order = order.map((id) => ({ id, k: crypto.createHash('sha256').update(seed + id).digest('hex') })).sort((a, b) => a.k.localeCompare(b.k)).map((x) => x.id);
    }
    const r = await GroupItem.updateOne({ _id: fresh._id, status: 'pending' }, { $set: { status: 'active', members: order, drawSeed: seed, round: 0, startDate: new Date() } });
    if (r.modifiedCount) {
      await card(conv, 'chama_started', `${fresh.title} has started. Payout order${seed ? ' (random draw)' : ''}: ${order.map((id, i) => `${i + 1}. ${names.get(id)}`).join(', ')}. Round 1: everyone pays ${money(fresh.amount)}.`, { item: String(fresh._id) });
    }
  } else {
    await card(conv, 'chama_accepted', `${names.get(sid(userId))} accepted ${fresh.title} (${fresh.accepted.length} of ${fresh.members.length}).`, { item: String(fresh._id) });
  }
  notify(conv);
}

// ---------------------------------------------------------------- contributions (8, MNY-01)

/** Members only need payments on (WAL-05) and the group's payments on. No ID needed. */
export async function contribute(userId, itemId, b) {
  const item = await GroupItem.findById(objectId(itemId, 'item'));
  if (!item) throw new HttpError(404, 'Not found');
  const conv = await groupFor(item.conversation, userId);
  const f = await financeOf(conv);
  if (!financeActive(f)) throw new HttpError(409, 'This group’s payments aren’t on');
  const wallet = await requireWallet(userId, { withPin: true });
  if (item.status !== 'active') throw new HttpError(409, item.status === 'pending' ? 'This chama starts when every member has accepted' : 'This is closed');
  let amount;
  let round;
  let shared;
  if (item.type === 'harambee') {
    if (item.deadline < new Date()) throw new HttpError(409, 'This harambee has passed its deadline');
    amount = wholeKes(b.amount, 10, 250_000, 'Amount');
  } else if (item.type === 'wallet') {
    amount = wholeKes(b.amount, 10, 250_000, 'Amount'); // anyone in the group, any time payments are on
  } else if (item.type === 'chama') {
    if (!has(item.members, userId)) throw new HttpError(403, 'You’re not a member of this chama');
    round = item.round;
    if (await Contribution.exists({ item: item._id, user: userId, round, status: { $in: ['completed', 'pending'] } })) throw new HttpError(409, 'You’ve already paid this round');
    amount = item.amount;
  } else {
    // A participant pays their share; anyone in the group (participant or not) can also pay
    // towards the shared balance: the unpaid shares of people who left.
    const owesShare = has(item.participants, userId) && !(await Contribution.exists({ item: item._id, user: userId, shared: { $ne: true }, status: { $in: ['completed', 'pending'] } }));
    if (owesShare && b.toShared !== true) amount = item.share;
    else {
      if (!(item.openBalance > 0)) throw new HttpError(409, has(item.participants, userId) ? 'You’ve already paid your share' : 'You’re not part of this bill');
      amount = wholeKes(b.amount, 1, item.openBalance, 'Amount');
      shared = true;
    }
  }
  const lim = await groupLimit(conv, f);
  if (lim.limited && amount > lim.room) {
    throw new HttpError(
      409,
      lim.room > 0
        ? `${limitText(lim)} It can take ${money(lim.room)} more now.`
        : `This group has reached its ${money(lim.cap)} limit. ${limitText(lim)}`,
      undefined,
      'group_limit'
    );
  }
  const visibility = ['harambee', 'wallet'].includes(item.type) && ['admin_only', 'anonymous'].includes(b.visibility) ? b.visibility : 'public'; // VIS-07
  const key = b.key ? String(b.key).slice(0, 80) : undefined;
  if (key) {
    const again = await MoneyTxn.findOne({ user: userId, idempotencyKey: key, kind: 'contribution' });
    if (again) return { status: again.status, txn: String(again._id) };
  }

  const giveBack = async () => shared && GroupItem.updateOne({ _id: item._id }, { $inc: { openBalance: amount } });
  if (shared && !(await GroupItem.updateOne({ _id: item._id, openBalance: { $gte: amount } }, { $inc: { openBalance: -amount } })).modifiedCount) {
    throw new HttpError(409, 'Someone just paid part of the shared balance. Reload and try again.');
  }
  if (b.source === 'mpesa') {
    const phone = kenyan(b.phone || wallet.phone);
    if (!phone) {
      await giveBack();
      throw new HttpError(400, 'Enter a Safaricom number');
    }
    if (await MoneyTxn.exists({ user: userId, kind: { $in: ['topup', 'contribution'] }, status: 'pending', createdAt: { $gte: new Date(Date.now() - 2 * 60_000) } })) {
      await giveBack();
      throw new HttpError(429, 'Finish the M-Pesa prompt on your phone first (or wait 2 minutes)');
    }
    const t = await MoneyTxn.create({ kind: 'contribution', status: 'pending', user: userId, amount, phone, group: conv._id, item: item._id, source: 'mpesa', idempotencyKey: key });
    await Contribution.create({ item: item._id, conversation: conv._id, user: userId, amount, source: 'mpesa', visibility, round, shared, status: 'pending', txn: t._id });
    try {
      const r = await requestStk({ ref: String(t._id), phone, amount });
      return { status: 'pending', txn: String(t._id), message: r.customerMessage || 'Check your phone and enter your M-Pesa PIN' };
    } catch (e) {
      await MoneyTxn.updateOne({ _id: t._id, status: 'pending' }, { $set: { status: 'failed', resultDesc: e.message } });
      await Contribution.updateOne({ txn: t._id }, { $set: { status: 'failed' } });
      await giveBack();
      throw new HttpError(e instanceof MpesaServiceError && e.status === 400 ? 400 : 502, `M-Pesa didn’t accept the request: ${e.message}`);
    }
  }

  try {
    await checkPin(wallet, b.pin);
  } catch (e) {
    await giveBack();
    throw e;
  }
  let t;
  let c;
  try {
    await inTransaction(async (session) => {
      [t] = await MoneyTxn.create([{ kind: 'contribution', status: 'completed', user: userId, amount, group: conv._id, item: item._id, source: 'wallet', idempotencyKey: key, completedAt: new Date() }], { session });
      [c] = await Contribution.create([{ item: item._id, conversation: conv._id, user: userId, amount, source: 'wallet', visibility, round, shared, status: 'completed', txn: t._id }], { session });
      await post(session, { txn: t._id, type: 'contribution', actor: userId, lines: [{ from: ACCOUNTS.user(userId), to: ACCOUNTS.item(item._id), amount }] });
    });
  } catch (e) {
    await giveBack();
    if (e.code === 11000 && key) return { status: 'completed' };
    if (e instanceof InsufficientFunds) throw new HttpError(400, 'Not enough money in your wallet. Top up, or pay with M-Pesa.');
    throw e;
  }
  tell(userId);
  await afterContribution(c, conv);
  return { status: 'completed', txn: String(t._id) };
}

/** Running totals, the card, and finishing an item that's now complete. */
async function afterContribution(c, conv) {
  const item = await GroupItem.findById(c.item);
  const first = !(await Contribution.exists({ item: c.item, user: c.user, status: 'completed', _id: { $ne: c._id } }));
  await GroupItem.updateOne({ _id: item._id }, { $inc: { raised: c.amount, contributors: first ? 1 : 0 } });
  const names = await namesOf([c.user]);
  const who = names.get(sid(c.user)) || 'A member';
  if (item.type === 'wallet') {
    await card(conv, 'contribution', c.visibility === 'public' ? `${who} sent ${money(c.amount)} to the group wallet.` : 'Someone sent money to the group wallet.', {
      item: String(item._id),
      ...(c.visibility === 'public' && { amount: c.amount, from: c.user }),
    });
  } else if (item.type === 'harambee') {
    // VIS-05: a private or anonymous gift shows no name and no amount.
    await card(conv, 'contribution', c.visibility === 'public' ? `${who} contributed ${money(c.amount)} to ${item.title}.` : `Someone has contributed to ${item.title}.`, {
      item: String(item._id),
      ...(c.visibility === 'public' && { amount: c.amount, from: c.user }),
    });
    const raised = (item.raised || 0) + c.amount;
    if (raised >= item.target && item.status === 'active') {
      await GroupItem.updateOne({ _id: item._id, status: 'active' }, { $set: { status: 'completed', completedAt: new Date() } });
      await card(conv, 'item_completed', `${item.title} reached its target of ${money(item.target)}.${item.autoTransfer ? '' : ` The money goes to ${payToText(item)}.`}`, { item: String(item._id) });
      await settleItem(item._id);
    }
  } else if (item.type === 'chama') {
    await card(conv, 'contribution', `${who} paid round ${(c.round ?? 0) + 1} of ${item.title} (${money(c.amount)}).`, { item: String(item._id), amount: c.amount, from: c.user });
    const paid = await Contribution.countDocuments({ item: item._id, round: c.round, status: 'completed' });
    if (paid >= item.members.length) {
      const recipient = item.members[c.round];
      const n2 = await namesOf([recipient]);
      await card(conv, 'chama_round_ready', `Everyone has paid round ${c.round + 1} of ${item.title}. The treasurer can now pay ${money(item.amount * item.members.length)} to ${n2.get(sid(recipient))} (with approvals).`, { item: String(item._id) });
    }
  } else {
    await card(conv, 'contribution', c.shared ? `${who} paid ${money(c.amount)} towards the shared balance of ${item.title}.` : `${who} paid their share of ${item.title} (${money(c.amount)}).`, { item: String(item._id), amount: c.amount, from: c.user });
    const fresh = await GroupItem.findById(item._id, 'participants openBalance status').lean();
    const payers = new Set((await Contribution.find({ item: item._id, status: 'completed', shared: { $ne: true } }, 'user').lean()).map((x) => sid(x.user)));
    const sharesIn = (fresh.participants || []).every((p) => payers.has(sid(p)));
    if (sharesIn && !(fresh.openBalance > 0) && fresh.status === 'active') {
      await GroupItem.updateOne({ _id: item._id, status: 'active' }, { $set: { status: 'completed', completedAt: new Date() } });
      await card(conv, 'item_completed', `Every share of ${item.title} is paid.${item.autoTransfer ? '' : ` The money goes to ${payToText(item)}.`}`, { item: String(item._id) });
      await settleItem(item._id);
    }
  }
  notify(conv);
}

moneyHooks.contributionPaid = async (t, receipt) => {
  const c = await Contribution.findOneAndUpdate({ txn: t._id, status: 'pending' }, { $set: { status: 'completed', receipt } }, { new: true });
  if (!c) return;
  const conv = await Conversation.findById(c.conversation);
  tell(t.user, { contributed: { amount: t.amount } });
  if (conv) await afterContribution(c, conv);
};
moneyHooks.contributionFailed = async (t, reason) => {
  // A payment towards a bill's shared balance that didn't go through: the amount is open again.
  const c = await Contribution.findOneAndUpdate({ txn: t._id, status: 'pending' }, { $set: { status: 'failed' } }, { new: false }).lean();
  if (c?.shared) await GroupItem.updateOne({ _id: c.item }, { $inc: { openBalance: c.amount } });
  emitToUser(t.user, 'wallet:update', { contributionFailed: { amount: t.amount, reason } });
};

// ---------------------------------------------------------------- termination (7.3, 12.7)

export async function terminateItem(userId, itemId, b) {
  const item = await GroupItem.findById(objectId(itemId, 'item'));
  if (!item) throw new HttpError(404, 'Not found');
  const conv = await groupFor(item.conversation, userId);
  const f = await financeOf(conv);
  if (!isOfficiating(f, userId)) throw new HttpError(403, 'Only the officiating admin can terminate'); // TRM-01
  if (item.type === 'wallet') throw new HttpError(409, 'The group wallet can’t be terminated');
  if (!['pending', 'active'].includes(item.status)) throw new HttpError(409, 'Only active items can be terminated');
  if (await GroupDispute.exists({ item: item._id, status: { $in: OPEN_DISPUTE } })) throw new HttpError(409, 'There’s an open dispute about this item'); // TRM-07
  const reason = String(b.reason || '');
  if (!TERMINATION_REASONS[reason] || reason === 'target_missed') throw new HttpError(400, 'Choose a reason');
  const explanation = String(b.explanation || '').trim().slice(0, 300);
  if (reason === 'other' && explanation.length < 10) throw new HttpError(400, 'Explain "Other" in at least 10 characters'); // TRM-02, AT-15
  const wallet = await requireWallet(userId, { withPin: true });
  await checkPin(wallet, b.pin);
  const held = await itemBalance(item._id);
  const refunds = reason !== 'goal_achieved' && held > 0;
  const r = await GroupItem.updateOne(
    { _id: item._id, status: { $in: ['pending', 'active'] } },
    { $set: { status: 'terminated', termination: { by: userId, at: new Date(), reason, explanation, held }, ...(refunds && { refund: { status: 'notice', after: new Date(Date.now() + REFUND_NOTICE_MS), done: 0 } }) } }
  );
  if (!r.modifiedCount) throw new HttpError(409, 'It changed meanwhile. Reload.');
  const label = TERMINATION_REASONS[reason];
  await card(
    conv,
    'item_terminated',
    `${item.title} was terminated by the ${await leadWord(f)}. Reason: ${label}${explanation ? ` (${explanation})` : ''}.${
      held ? (refunds ? ` ${money(held)} will be refunded to the people who paid, after 24 hours. Any member can raise a dispute before then to stop it.` : ` ${money(held)} goes to ${payToText(item) || 'the beneficiary'}.`) : ''
    }`,
    { item: String(item._id) }
  );
  if (reason === 'goal_achieved') await settleItem(item._id);
  notify(conv);
}

/** Refunds after the notice window (the sweeper calls this). Each contribution is refunded once. */
async function runRefund(item) {
  if (await GroupDispute.exists({ item: item._id, status: { $in: OPEN_DISPUTE } })) {
    await GroupItem.updateOne({ _id: item._id }, { $set: { 'refund.status': 'held' } });
    return;
  }
  const r = await GroupItem.updateOne({ _id: item._id, 'refund.status': 'notice' }, { $set: { 'refund.status': 'processing' } });
  if (!r.modifiedCount) return;
  const filter = { item: item._id, status: 'completed', ...(item.type === 'chama' && { round: item.round }) }; // TRM-08
  let total = 0;
  for (const c of await Contribution.find(filter)) {
    try {
      await inTransaction(async (session) => {
        const u = await Contribution.updateOne({ _id: c._id, status: 'completed' }, { $set: { status: 'refunded' } }, { session });
        if (!u.modifiedCount) return;
        const [t] = await MoneyTxn.create([{ kind: 'group_refund', status: 'completed', user: c.user, toUser: c.user, amount: c.amount, group: c.conversation, item: item._id, completedAt: new Date(), note: `Refund: ${item.title}`.slice(0, 140) }], { session });
        // (Refunds go to the payer's wallet, M-Pesa contributions included: they can withdraw from there.)
        await post(session, { txn: t._id, type: 'group_refund', lines: [{ from: ACCOUNTS.item(item._id), to: ACCOUNTS.user(c.user), amount: c.amount }] });
        total += c.amount;
      });
      tell(c.user, { refunded: { amount: c.amount, title: item.title } });
    } catch (e) {
      if (!(e instanceof InsufficientFunds)) throw e;
      console.error('[group finance] refund short', String(item._id), e.message);
    }
  }
  await GroupItem.updateOne({ _id: item._id }, { $set: { 'refund.status': 'done', 'refund.done': total } });
  const conv = await Conversation.findById(item.conversation);
  if (conv) {
    await card(conv, 'refund_done', `Refunds for ${item.title} are done: ${money(total)} went back to the people who paid (to their ChatApp wallets).`, { item: String(item._id) });
    notify(conv);
  }
}

async function resumeHeldRefunds(conversationId) {
  const held = await GroupItem.find({ conversation: conversationId, 'refund.status': 'held' });
  for (const item of held) {
    if (await GroupDispute.exists({ item: item._id, status: { $in: OPEN_DISPUTE } })) continue;
    await GroupItem.updateOne({ _id: item._id, 'refund.status': 'held' }, { $set: { 'refund.status': 'notice', 'refund.after': new Date() } });
  }
}

// ---------------------------------------------------------------- withdrawals (9, 12.6)

/**
 * Move a harambee's or bill split's money into the group wallet. The money stays in the group, so
 * only the treasurer and the admin in charge decide: either asks, the other approves (no
 * signatories, no fee). Not blocked by disputes or the gap between withdrawals.
 */
export async function requestMove(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (!financeActive(f)) throw new HttpError(409, 'Group payments aren’t on');
  if (!f.treasurer || !f.officiatingAdmin) throw new HttpError(409, 'Moving money to the group wallet needs both a treasurer and an admin in charge');
  const lead = isOfficiating(f, userId);
  if (!lead && sid(f.treasurer) !== sid(userId)) throw new HttpError(403, 'Only the treasurer or the admin in charge can move money to the group wallet');
  await requireWallet(userId);
  const item = await GroupItem.findOne({ _id: objectId(b.item, 'item'), conversation: conv._id });
  if (!item || !['harambee', 'bill'].includes(item.type)) throw new HttpError(400, 'Choose a harambee or bill split');
  if (item.status === 'active' && item.type === 'harambee' && item.mode === 'all_or_nothing') throw new HttpError(409, 'An all-or-nothing harambee can be moved only once it reaches its target');
  if (item.refund && item.refund.status !== 'done') throw new HttpError(409, 'Its refunds aren’t finished');
  if (await GroupWithdrawal.exists({ item: item._id, status: { $in: OPEN_WITHDRAWAL } })) throw new HttpError(409, 'There’s already an open request for this one');
  const balance = await itemBalance(item._id);
  if (balance <= 0) throw new HttpError(409, `${item.title} holds nothing to move`);
  const amount = b.amount == null || b.amount === '' ? balance : wholeKes(b.amount, 1, balance, 'Amount');
  const wallet = await walletItemOf(conv, f);
  const reason = String(b.reason || '').trim().slice(0, 200) || `Move ${item.title} to the group wallet`;
  const approver = lead ? f.treasurer : f.officiatingAdmin;
  const w = await GroupWithdrawal.create({
    conversation: conv._id,
    item: item._id,
    requestedBy: userId,
    amount,
    fee: 0,
    destination: { kind: 'wallet', name: 'Group wallet', registered: true },
    reason,
    approvers: [approver],
    expiresAt: new Date(Date.now() + REQUEST_TTL_MS),
  });
  const names = await namesOf([userId, approver]);
  const word = await leadWord(f);
  await card(
    conv,
    'move_requested',
    `${names.get(sid(userId))} (${lead ? word : 'treasurer'}) asked to move ${money(amount)} from ${item.title} to the group wallet${item.beneficiary && item.beneficiary.kind !== 'wallet' ? ` instead of ${item.beneficiary.name}` : ''}. Waiting for ${names.get(sid(approver))} (${lead ? 'treasurer' : word}) to agree. Signatories aren’t needed: the money stays in the group.`,
    { item: String(item._id), amount }
  );
  emitToUser(approver, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), approvalNeeded: String(w._id) });
  notify(conv);
  return { ...w.toObject(), wallet: String(wallet._id) };
}

export async function requestWithdrawal(userId, conversationId, b) {
  if (b?.destination?.kind === 'wallet') return requestMove(userId, conversationId, { ...b, item: b.item });
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (sid(f.treasurer) !== sid(userId)) throw new HttpError(403, 'Only the treasurer can request a withdrawal'); // MNY-02
  if (f.state !== 'active') throw new HttpError(409, 'Withdrawals unlock when the treasurer and signatories are approved'); // MNY-05, AT-07
  if (memberIds(conv).length < 3) throw new HttpError(409, 'Payments paused: a group needs at least 3 members'); // GRP-08
  await requireWallet(userId);
  const fz = await freeze(conv._id);
  if (fz.frozen) throw new HttpError(409, fz.disputes ? 'Withdrawals are paused while a dispute is open' : 'Withdrawals are paused while a vote is open'); // AT-19
  if (await GroupWithdrawal.exists({ conversation: conv._id, status: { $in: OPEN_WITHDRAWAL }, 'destination.kind': { $ne: 'wallet' } })) throw new HttpError(409, 'Another request is still open (one at a time)');
  if (f.lastWithdrawalAt && +f.lastWithdrawalAt + WITHDRAW_GAP_MS > Date.now()) throw new HttpError(429, 'Wait 30 minutes between withdrawal requests'); // MNY-07, AT-20

  const item = await GroupItem.findOne({ _id: objectId(b.item, 'item'), conversation: conv._id });
  if (!item) throw new HttpError(400, 'Choose which harambee, chama or bill the money is for');
  const reason = text(b.reason, 10, 200, 'Reason'); // MNY-08
  const s = await settings();
  let destination;
  let fee = 0;
  let amount;
  if (b.destination?.kind === 'member') {
    const to = objectId(b.destination.user, 'member');
    if (!memberIds(conv).includes(to)) throw new HttpError(400, 'You can only send to members of this group');
    const w = await walletOf(to);
    if (!w) throw new HttpError(400, 'This person hasn’t turned on payments yet', undefined, 'recipient_not_opted_in');
    amount = wholeKes(b.amount, 1, 1_000_000, 'Amount');
    destination = { kind: 'member', user: to, name: w.fullName, registered: true };
  } else if (b.destination?.kind === 'mpesa') {
    amount = wholeKes(b.amount, 10, s.withdrawMax, 'Amount');
    fee = withdrawalFee(amount, s);
    if (b.destination.id) {
      const d = f.destinations.id(b.destination.id);
      if (!d) throw new HttpError(400, 'Choose a registered withdrawal number');
      destination = { kind: 'mpesa', phone: d.phone, name: d.accountName, registered: true };
    } else {
      const phone = kenyan(b.destination.phone);
      if (!phone) throw new HttpError(400, 'Enter a Safaricom number');
      const registered = f.destinations.find((d) => d.phone === phone);
      destination = { kind: 'mpesa', phone, name: registered?.accountName || text(b.destination.name, 2, 80, 'Account name'), registered: !!registered };
    }
  } else throw new HttpError(400, 'Choose where the money goes');
  const balance = await itemBalance(item._id);
  if (amount + fee > balance) throw new HttpError(400, fee ? `Not enough in ${item.title}: ${money(amount)} plus the ${money(fee)} fee is more than ${money(balance)}` : `Not enough in ${item.title} (${money(balance)})`);
  let document;
  if (b.document) document = (await ownDocs(userId, [b.document], 'withdrawal'))[0];
  if (amount > DOCUMENT_ABOVE && !document) throw new HttpError(400, `Requests above ${money(DOCUMENT_ABOVE)} need a supporting document (invoice, receipt or letter)`);

  const approvers = [f.officiatingAdmin, ...f.signatories].filter((a) => a && sid(a) !== sid(userId));
  if (!approvers.length) throw new HttpError(409, 'There’s nobody to approve this');
  // Approvers not yet ID-verified can approve only payouts within the unverified limit.
  // The same for a treasurer not yet verified: they can ask only within the limit.
  const cap = groupUnverifiedCap(s);
  if (amount + fee > cap) {
    const ok = await verifiedSet([userId, ...approvers]);
    if (!ok.has(sid(userId))) throw new HttpError(403, `Payouts above ${money(cap)} need your ID verified. Ask for ${money(Math.max(0, cap - fee))} or less, or verify your ID first.`);
    if (approvers.some((a) => !ok.has(sid(a)))) throw new HttpError(409, `Payouts above ${money(cap)} need every approver ID-verified. Ask for ${money(Math.max(0, cap - fee))} or less, or wait until they verify.`);
  }
  const key = b.key ? String(b.key).slice(0, 80) : undefined;
  let w;
  try {
    w = await GroupWithdrawal.create({ conversation: conv._id, item: item._id, requestedBy: userId, amount, fee, destination, reason, document, approvers, expiresAt: new Date(Date.now() + REQUEST_TTL_MS), idempotencyKey: key });
  } catch (e) {
    if (e.code === 11000 && key) return GroupWithdrawal.findOne({ requestedBy: userId, idempotencyKey: key });
    throw e;
  }
  await GroupFinance.updateOne({ _id: f._id }, { $set: { lastWithdrawalAt: new Date() } });
  const names = await namesOf([userId, ...approvers]);
  await card(
    conv,
    'withdrawal_requested',
    `The treasurer (${names.get(sid(userId))}) asked to ${destination.kind === 'member' ? 'send' : 'withdraw'} ${money(amount)} from ${item.title} to ${destination.name}${destination.registered ? '' : ' (a new number: 24-hour wait after approval)'} for: ${reason}. Waiting for ${approvers.map((a) => names.get(sid(a))).join(', ')} to approve.`,
    { item: String(item._id), amount }
  );
  for (const a of approvers) emitToUser(a, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), approvalNeeded: String(w._id) });
  notify(conv);
  return w;
}

export async function decideWithdrawal(userId, withdrawalId, { decision, pin, device }) {
  const w = await GroupWithdrawal.findById(objectId(withdrawalId, 'request'));
  if (!w) throw new HttpError(404, 'Request not found');
  const conv = await groupFor(w.conversation, userId);
  if (!has(w.approvers, userId)) throw new HttpError(403, 'You’re not an approver of this request');
  if (sid(w.requestedBy) === sid(userId)) throw new HttpError(403, 'You can’t approve your own request'); // MNY-09
  if (w.status !== 'requested') throw new HttpError(409, 'This request is no longer waiting for approval');
  if (w.expiresAt < new Date()) throw new HttpError(409, 'This request has expired');
  if (w.approvals.some((a) => sid(a.user) === sid(userId))) throw new HttpError(409, 'You’ve already decided');
  if (!['approve', 'reject'].includes(decision)) throw new HttpError(400, 'Approve or reject');
  const wallet = await requireWallet(userId, { withPin: true });
  if (decision === 'approve' && w.destination.kind !== 'wallet' && !(await isVerified(userId))) {
    // Not ID-verified (yet): may approve payouts within the unverified limit only.
    const cap = groupUnverifiedCap(await settings());
    if (w.amount + (w.fee || 0) > cap) throw new HttpError(403, `Payouts above ${money(cap)} need your ID verified. Verify your ID (or wait for its review) to approve this one.`);
  }
  await checkPin(wallet, pin);
  const at = new Date();
  const r = await GroupWithdrawal.updateOne(
    { _id: w._id, status: 'requested', 'approvals.user': { $ne: userId } },
    { $push: { approvals: { user: userId, decision, at, device: String(device || '').slice(0, 200) } }, ...(decision === 'reject' && { $set: { status: 'rejected' } }) }
  );
  if (!r.modifiedCount) throw new HttpError(409, 'It changed meanwhile. Reload.');
  const names = await namesOf([userId]);
  if (decision === 'reject') {
    await card(conv, 'withdrawal_rejected', w.destination.kind === 'wallet' ? `${names.get(sid(userId))} didn’t agree to move ${money(w.amount)} to the group wallet. Nothing moved.` : `${names.get(sid(userId))} rejected the request to pay ${money(w.amount)} to ${w.destination.name}. Nothing was paid.`, { item: String(w.item) });
    notify(conv);
    return;
  }
  const fresh = await GroupWithdrawal.findById(w._id);
  const allIn = fresh.approvers.every((a) => fresh.approvals.some((x) => sid(x.user) === sid(a) && x.decision === 'approve'));
  if (!allIn) {
    notify(conv);
    return;
  }
  if (!fresh.destination.registered) {
    await GroupWithdrawal.updateOne({ _id: fresh._id, status: 'requested' }, { $set: { status: 'waiting', executeAfter: new Date(Date.now() + NEW_DESTINATION_DELAY_MS) } });
    await card(conv, 'withdrawal_waiting', `Everyone approved paying ${money(fresh.amount)} to ${fresh.destination.name}. It’s a new number, so it will be paid after 24 hours.`, { item: String(fresh.item) });
    notify(conv);
    return;
  }
  await GroupWithdrawal.updateOne({ _id: fresh._id, status: 'requested' }, { $set: { status: 'waiting', executeAfter: new Date() } });
  await execute(await GroupWithdrawal.findById(fresh._id));
}

/** Pays an approved request. Blocked while a vote or dispute is open (it then waits). */
async function execute(w) {
  if (w.status !== 'waiting' || (w.executeAfter && w.executeAfter > new Date())) return;
  const conv = await Conversation.findById(w.conversation);
  if (!conv) return;
  const f = await financeOf(conv);
  if (w.destination.kind === 'wallet') return executeMove(w, conv, f);
  if ((await freeze(conv._id)).frozen || f.state !== 'active' || memberIds(conv).length < 3) return; // the sweeper tries again
  const claimed = await GroupWithdrawal.updateOne({ _id: w._id, status: 'waiting' }, { $set: { status: 'executing' } });
  if (!claimed.modifiedCount) return;
  const item = await GroupItem.findById(w.item);
  const names = await namesOf([...w.approvals.map((a) => a.user)]);
  const approvedBy = w.approvals.map((a) => names.get(sid(a.user))).join(', ');
  try {
    if (w.destination.kind === 'member') {
      let t;
      await inTransaction(async (session) => {
        [t] = await MoneyTxn.create([{ kind: 'group_send', status: 'completed', user: w.requestedBy, toUser: w.destination.user, amount: w.amount, group: conv._id, item: w.item, note: w.reason.slice(0, 140), completedAt: new Date() }], { session });
        await post(session, { txn: t._id, type: 'group_send', actor: w.requestedBy, lines: [{ from: ACCOUNTS.item(w.item), to: ACCOUNTS.user(w.destination.user), amount: w.amount }] });
      });
      await GroupWithdrawal.updateOne({ _id: w._id }, { $set: { status: 'done', txn: t._id } });
      tell(w.destination.user, { received: { amount: w.amount, group: String(conv._id) } });
      await card(conv, 'withdrawal_done', `Treasurer sent ${money(w.amount)} from ${item?.title || 'the pot'} to ${w.destination.name} for: ${w.reason}. Approved by ${approvedBy}.`, { item: String(w.item), amount: w.amount });
      await afterPayout(w, item, conv);
    } else {
      let t;
      await inTransaction(async (session) => {
        [t] = await MoneyTxn.create(
          [{ kind: 'group_withdrawal', status: 'processing', user: w.requestedBy, amount: w.amount, fee: w.fee, phone: w.destination.phone, group: conv._id, item: w.item, note: w.reason.slice(0, 140), dispatched: false, dispatchAttempts: 0 }],
          { session }
        );
        await post(session, { txn: t._id, type: 'withdrawal_hold', actor: w.requestedBy, lines: [{ from: ACCOUNTS.item(w.item), to: ACCOUNTS.hold, amount: w.amount + w.fee }] });
      });
      await GroupWithdrawal.updateOne({ _id: w._id }, { $set: { txn: t._id } });
      await card(conv, 'withdrawal_sending', `Paying ${money(w.amount)} from ${item?.title || 'the pot'} to ${w.destination.name} by M-Pesa${w.fee ? ` (ChatApp fee ${money(w.fee)})` : ''}. Approved by ${approvedBy}.`, { item: String(w.item), amount: w.amount });
      await dispatchPayout(t);
    }
  } catch (e) {
    const msg = e instanceof InsufficientFunds ? 'Not enough money in the item any more' : e.message;
    await GroupWithdrawal.updateOne({ _id: w._id, status: 'executing', txn: { $exists: false } }, { $set: { status: 'failed', resultNote: msg } });
    await card(conv, 'withdrawal_failed', `The payment of ${money(w.amount)} to ${w.destination.name} couldn’t be made: ${msg}. Nothing left the pot.`, { item: String(w.item) });
    if (!(e instanceof InsufficientFunds)) console.error('[group finance] execute', e);
  }
  notify(conv);
}

/** A move into the group wallet, once agreed. From then on the item's money goes to the group wallet. */
async function executeMove(w, conv, f) {
  const claimed = await GroupWithdrawal.updateOne({ _id: w._id, status: 'waiting' }, { $set: { status: 'executing' } });
  if (!claimed.modifiedCount) return;
  const item = await GroupItem.findById(w.item);
  try {
    const wallet = await walletItemOf(conv, f);
    if (!item || !wallet) throw new Error('The group wallet isn’t available');
    const t = await moveToWallet(conv, item, wallet, w.amount, { actor: w.requestedBy, note: w.reason });
    await GroupWithdrawal.updateOne({ _id: w._id }, { $set: { status: 'done', txn: t._id } });
    // Redirected: anything still to come in goes to the group wallet too.
    await GroupItem.updateOne({ _id: item._id }, { $set: { beneficiary: { kind: 'wallet', name: 'Group wallet' }, autoTransfer: true }, ...(item.transfer?.status === 'failed' && { $unset: { transfer: 1 } }) });
    const names = await namesOf([w.requestedBy, ...w.approvals.map((a) => a.user)]);
    await card(conv, 'move_done', `${money(w.amount)} from ${item.title} moved to the group wallet. Asked by ${names.get(sid(w.requestedBy))}, agreed by ${w.approvals.map((a) => names.get(sid(a.user))).join(', ')}.${item.status === 'active' ? ` Anything more paid to ${item.title} goes to the group wallet too.` : ''}`, { item: String(item._id), amount: w.amount });
    if (['completed', 'terminated'].includes(item.status)) await settleItem(item._id);
  } catch (e) {
    const msg = e instanceof InsufficientFunds ? `Not enough in ${item?.title || 'the item'} any more` : e.message;
    await GroupWithdrawal.updateOne({ _id: w._id, status: 'executing' }, { $set: { status: 'failed', resultNote: msg } });
    await card(conv, 'withdrawal_failed', `Moving ${money(w.amount)} to the group wallet didn’t work: ${msg}. Nothing moved.`, { item: String(w.item) });
  }
  notify(conv);
}

/** A chama round paid to its recipient moves the chama on; the last round completes it. */
async function afterPayout(w, item, conv) {
  if (!item) return;
  if (item.type === 'chama' && item.status === 'active' && w.destination.kind === 'member' && sid(item.members[item.round]) === sid(w.destination.user)) {
    const next = item.round + 1;
    if (next >= item.members.length) {
      await GroupItem.updateOne({ _id: item._id, round: item.round }, { $set: { status: 'completed', completedAt: new Date() } });
      await card(conv, 'item_completed', `${item.title} is complete: every member has received their payout.`, { item: String(item._id) });
    } else {
      await GroupItem.updateOne({ _id: item._id, round: item.round }, { $set: { round: next } });
      const names = await namesOf([item.members[next]]);
      await card(conv, 'chama_round', `${item.title}: round ${next + 1} starts. Everyone pays ${money(item.amount)}; ${names.get(sid(item.members[next]))} receives this round.`, { item: String(item._id) });
    }
  }
}

moneyHooks.payoutSettled = async (t, receipt) => {
  const w = await GroupWithdrawal.findOneAndUpdate({ txn: t._id, status: 'executing' }, { $set: { status: 'done', resultNote: receipt ? `M-Pesa ${receipt}` : '' } }, { new: true });
  if (!w) return;
  const conv = await Conversation.findById(w.conversation);
  const item = await GroupItem.findById(w.item);
  if (!conv) return;
  await card(conv, 'withdrawal_done', `Treasurer withdrew ${money(w.amount)} from ${item?.title || 'the pot'} to ${w.destination.name} for: ${w.reason}.${receipt ? ` M-Pesa receipt ${receipt}.` : ''}`, { item: String(w.item), amount: w.amount });
  await afterPayout(w, item, conv);
  notify(conv);
};
moneyHooks.payoutRefunded = async (t, reason) => {
  const w = await GroupWithdrawal.findOneAndUpdate({ txn: t._id, status: 'executing' }, { $set: { status: 'failed', resultNote: reason } }, { new: true });
  if (!w) return;
  const conv = await Conversation.findById(w.conversation);
  if (!conv) return;
  await card(conv, 'withdrawal_failed', `M-Pesa couldn’t pay ${money(w.amount)} to ${w.destination.name} (${reason}). The money is back in the pot.`, { item: String(w.item) });
  notify(conv);
};

// ---------------------------------------------------------------- disputes (11, 12.8)

export async function raiseDispute(userId, conversationId, b) {
  let conv;
  try {
    conv = await groupFor(conversationId, userId);
  } catch (e) {
    // Someone who left can still raise one within 72 hours of leaving.
    if (e.status !== 403 || !(await exitHooks.departedMayDispute?.(userId, conversationId))) throw e;
    conv = await Conversation.findById(conversationId);
  }
  const f = await financeOf(conv);
  if (f.state === 'off' && !f.historyStartedAt) throw new HttpError(409, 'Disputes are about group payments, which aren’t on in this group');
  // DSP-07: 3 dismissed disputes in 30 days → 14 days' cooldown.
  const month = new Date(Date.now() - 30 * 24 * HOUR);
  const dismissed = await GroupDispute.find({ raisedBy: userId, status: 'dismissed', 'resolution.at': { $gte: month } }).sort({ 'resolution.at': -1 }).limit(3).lean();
  if (dismissed.length >= 3 && +dismissed[2].resolution.at + 14 * 24 * HOUR > Date.now()) {
    throw new HttpError(429, 'Several of your recent disputes were dismissed. You can raise a new one 14 days after the last of them.');
  }
  if ((await GroupDispute.countDocuments({ conversation: conv._id, raisedBy: userId, status: { $in: OPEN_DISPUTE } })) >= 2) throw new HttpError(429, 'You already have open disputes in this group');
  const type = String(b.type || '');
  if (!DISPUTE_TYPES[type]) throw new HttpError(400, 'Choose the type of dispute');
  const description = text(b.description, 20, 1000, 'Description');
  if (b.declaration !== true) throw new HttpError(400, 'Confirm the information is true');
  let item;
  let withdrawal;
  if (b.item) item = (await GroupItem.exists({ _id: objectId(b.item, 'item'), conversation: conv._id })) ? b.item : null;
  if (b.withdrawal) withdrawal = (await GroupWithdrawal.exists({ _id: objectId(b.withdrawal, 'request'), conversation: conv._id })) ? b.withdrawal : null;
  const documents = await ownDocs(userId, (b.documents || []).slice(0, 5), 'dispute');
  const d = await GroupDispute.create({ conversation: conv._id, raisedBy: userId, type, item, withdrawal, description, requestedOutcome: String(b.requestedOutcome || '').slice(0, 60), documents });
  if (item) await GroupItem.updateOne({ _id: item, 'refund.status': 'notice' }, { $set: { 'refund.status': 'held' } });
  await card(conv, 'dispute_raised', `A dispute was raised: ${DISPUTE_TYPES[type]}. Withdrawals and sends are paused until the ChatApp team resolves it. Contributions still work.`);
  if (f.officiatingAdmin) emitToUser(f.officiatingAdmin, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), dispute: String(d._id) });
  notify(conv);
  return d;
}

/** What a dispute decision can change (DSP-04, DSP-09). */
async function applyDisputeAction(conv, action) {
  if (!action?.type) return;
  const f = await financeOf(conv);
  if (action.type === 'change_admin') {
    const to = sid(action.user);
    if (!conv.member(to)) throw new HttpError(400, 'The new officiating admin must be in the group');
    if (!(await isVerified(to))) throw new HttpError(400, 'The new officiating admin must have a verified ID');
    const set = { officiatingAdmin: to };
    // Separation of duties: they can't keep a treasurer or signatory role.
    if (sid(f.treasurer) === to || has(f.signatories, to)) Object.assign(set, { treasurer: null, signatories: [], rolesState: 'none', ...(f.state === 'active' && { state: 'active_locked' }) });
    await GroupFinance.updateOne({ _id: f._id }, { $set: set });
    await Conversation.updateOne({ _id: conv._id, 'participants.user': to }, { $set: { 'participants.$.role': 'admin' } });
    const names = await namesOf([to]);
    await card(conv, 'admin_changed', `${names.get(to)} is now the officiating admin (dispute decision).`);
  }
  if (action.type === 'remove_roles') {
    await GroupFinance.updateOne({ _id: f._id }, { $set: { treasurer: null, signatories: [], rolesState: 'none', ...(f.state === 'active' && { state: 'active_locked' }) }, $unset: { proposal: 1 } });
    await card(conv, 'roles_removed', 'The treasurer and signatories were removed (dispute decision). Withdrawals stay locked until new ones are voted in.');
  }
}

/** Platform: dismiss, resolve (with an action), ask members to vote, or ask for more information. */
export async function resolveDispute(staffId, disputeId, b) {
  const d = await GroupDispute.findById(objectId(disputeId, 'dispute'));
  if (!d) throw new HttpError(404, 'Dispute not found');
  if (!['open', 'needs_info'].includes(d.status)) throw new HttpError(409, 'This dispute is already decided or being voted on');
  const conv = await Conversation.findById(d.conversation);
  if (!conv) throw new HttpError(404, 'Group not found');
  const f = await financeOf(conv);
  const note = String(b.note || '').trim().slice(0, 500);
  if (note.length < 5) throw new HttpError(400, 'Write a note the group will see (at least 5 characters)');
  const action = b.action?.type ? { type: b.action.type, ...(b.action.user && { user: objectId(b.action.user, 'member') }) } : null;
  if (action && !['change_admin', 'remove_roles', 'reinstate'].includes(action.type)) throw new HttpError(400, 'Unknown action');
  if (action?.type === 'reinstate' && d.type !== 'member_removal') throw new HttpError(400, 'Only a removed member can be added back');
  if (action?.type === 'change_admin' && !action.user) throw new HttpError(400, 'Choose the new officiating admin');

  if (b.outcome === 'more_info') {
    await GroupDispute.updateOne({ _id: d._id }, { $set: { status: 'needs_info', resolution: { outcome: 'more_info', note, by: staffId, at: new Date() } } });
    emitToUser(d.raisedBy, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id) });
    await card(conv, 'dispute_update', `The ChatApp team asked for more information about the dispute (${DISPUTE_LABELS[d.type]}): ${note}`);
  } else if (b.outcome === 'vote') {
    const def = { change_admin: 0.75, change_roles: f.request?.threshold || 0.51 }[d.type];
    const threshold = def ?? Math.min(0.9, Math.max(0.5, Number(b.threshold) / 100 || 0.5)); // DSP-05
    const vote = await openVote(conv, {
      type: 'dispute',
      subject: { dispute: d._id, action },
      title: `Dispute: ${DISPUTE_LABELS[d.type]}${action?.type === 'change_admin' ? ' (new officiating admin)' : action?.type === 'remove_roles' ? ' (remove treasurer and signatories)' : ''}`,
      threshold,
      exclude: [f.officiatingAdmin, action?.user].filter(Boolean),
    });
    await GroupDispute.updateOne({ _id: d._id }, { $set: { status: 'member_vote', vote: vote._id, resolution: { outcome: 'vote', note, by: staffId, at: new Date() } } });
    await card(conv, 'dispute_vote', `The ChatApp team asked members to vote on the dispute (${DISPUTE_LABELS[d.type]}): ${note}. More than ${pct(threshold)} must allow.`);
  } else if (b.outcome === 'resolve' || b.outcome === 'dismiss') {
    if (b.outcome === 'resolve' && SYSTEM_DISPUTES.includes(d.type)) await exitHooks.apply?.(conv, d, staffId, action);
    else if (b.outcome === 'resolve' && action) await applyDisputeAction(conv, action);
    await GroupDispute.updateOne({ _id: d._id }, { $set: { status: b.outcome === 'resolve' ? 'resolved' : 'dismissed', resolution: { outcome: b.outcome, note, action: b.outcome === 'resolve' ? action : undefined, by: staffId, at: new Date() } } });
    await card(conv, 'dispute_result', `The dispute (${DISPUTE_LABELS[d.type]}) was ${b.outcome === 'resolve' ? 'resolved' : 'dismissed'} by the ChatApp team: ${note}`);
    await resumeHeldRefunds(conv._id);
  } else throw new HttpError(400, 'Choose dismiss, resolve, ask members to vote, or ask for more information');
  notify(conv);
  return GroupDispute.findById(d._id);
}

// ---------------------------------------------------------------- history access (13)

export async function requestHistory(userId, conversationId, { reason }) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  const me = conv.member(userId);
  if (!f.historyStartedAt || !(me.joinedAt > f.historyStartedAt)) throw new HttpError(409, 'You can already see all of this group’s money history');
  if (await HistoryRequest.exists({ conversation: conv._id, user: userId, status: { $in: ['pending', 'approved'] } })) throw new HttpError(409, 'You’ve already asked');
  await HistoryRequest.create({ conversation: conv._id, user: userId, reason: String(reason || '').trim().slice(0, 200) });
  if (f.officiatingAdmin) emitToUser(f.officiatingAdmin, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), historyRequest: true });
}

export async function decideHistory(userId, requestId, { approve }) {
  const h = await HistoryRequest.findById(objectId(requestId, 'request'));
  if (!h) throw new HttpError(404, 'Request not found');
  const conv = await groupFor(h.conversation, userId);
  const f = await financeOf(conv);
  if (!isOfficiating(f, userId)) throw new HttpError(403, 'Only the officiating admin decides history requests');
  await HistoryRequest.updateOne({ _id: h._id, status: 'pending' }, { $set: { status: approve ? 'approved' : 'denied', decidedBy: userId, decidedAt: new Date() } });
  emitToUser(h.user, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id) });
}

/** "3 active" tags for the chat list. */
export async function activeCounts(userId) {
  const convs = await Conversation.find({ type: 'group', 'participants.user': userId }, '_id').lean();
  const rows = await GroupItem.aggregate([{ $match: { conversation: { $in: convs.map((c) => c._id) }, type: { $ne: 'wallet' }, status: { $in: ['pending', 'active'] } } }, { $group: { _id: '$conversation', n: { $sum: 1 } } }]);
  return Object.fromEntries(rows.map((r) => [String(r._id), r.n]));
}

// An admin in charge whose ID is approved becomes the officiating admin of groups with payments on.
verificationHooks.approved = async (userId) => {
  for (const f of await GroupFinance.find({ officiatingAdmin: userId, state: { $in: ['active_locked', 'active'] }, leadTitle: { $ne: 'acting' } })) {
    const conv = await Conversation.findById(f.conversation);
    if (!conv) continue;
    const names = await namesOf([userId]);
    await card(conv, 'lead_verified', `${names.get(sid(userId))}’s ID is verified: they’re now the officiating admin.`);
    notify(conv);
  }
};

/** Once at startup: the title is worked out from verification now, not stored on approval. */
export async function upgradeGroupFinance() {
  await GroupFinance.updateMany({ leadTitle: 'officiating' }, { $unset: { leadTitle: 1 } });
  // Groups with payments on get their group wallet.
  for (const f of await GroupFinance.find({ state: { $in: ['active_locked', 'active'] } })) {
    const conv = await Conversation.findById(f.conversation);
    if (conv) await walletItemOf(conv, f);
  }
}

// ---------------------------------------------------------------- the sweeper

/** Every minute: closes votes, expires requests, pays waiting ones, ends harambees, runs refunds. */
export function startGroupFinanceSweeper() {
  const tick = async () => {
    try {
      const now = new Date();
      for (const v of await GroupVote.find({ status: 'open', closesAt: { $lte: now } }).limit(50)) await closeVote(v, 'expired');
      // A removal dispute not decided in 5 days (weekends count) is dropped: the removal stands.
      for (const d of await GroupDispute.find({ status: { $in: ['open', 'needs_info'] }, dueAt: { $lte: now } }).limit(50)) {
        const r = await GroupDispute.updateOne({ _id: d._id, status: { $in: ['open', 'needs_info'] } }, { $set: { status: 'dismissed', resolution: { outcome: 'dropped', note: 'Not decided within 5 days: dropped', at: now } } });
        const conv = r.modifiedCount && (await Conversation.findById(d.conversation));
        if (conv) {
          await card(conv, 'dispute_result', `The dispute (${DISPUTE_LABELS[d.type]}) wasn’t decided within 5 days and was dropped. The group carries on.`);
          await resumeHeldRefunds(conv._id);
          notify(conv);
        }
      }
      for (const f of await GroupFinance.find({ 'handover.expiresAt': { $lte: now } }).limit(50)) {
        await GroupFinance.updateOne({ _id: f._id }, { $unset: { handover: 1 } });
        const conv = await Conversation.findById(f.conversation);
        if (conv) {
          await card(conv, 'handover_expired', 'The handover expired: not every admin accepted within 72 hours.');
          notify(conv);
        }
      }
      for (const w of await GroupWithdrawal.find({ status: 'requested', expiresAt: { $lte: now } }).limit(50)) {
        const r = await GroupWithdrawal.updateOne({ _id: w._id, status: 'requested' }, { $set: { status: 'expired' } });
        const conv = r.modifiedCount && (await Conversation.findById(w.conversation));
        if (conv) {
          await card(conv, 'withdrawal_expired', w.destination.kind === 'wallet' ? `The request to move ${money(w.amount)} to the group wallet expired. Nothing moved.` : `The request to pay ${money(w.amount)} to ${w.destination.name} expired without every approval. Nothing was paid.`, { item: String(w.item) });
          notify(conv);
        }
      }
      for (const w of await GroupWithdrawal.find({ status: 'waiting', executeAfter: { $lte: now } }).limit(20)) await execute(w);
      // Harambees past their deadline: all-or-nothing ones that missed refund; others complete.
      for (const item of await GroupItem.find({ type: 'harambee', status: 'active', deadline: { $lte: now } }).limit(20)) {
        const conv = await Conversation.findById(item.conversation);
        if (!conv) continue;
        if (item.mode === 'all_or_nothing' && item.raised < item.target) {
          const held = await itemBalance(item._id);
          await GroupItem.updateOne(
            { _id: item._id, status: 'active' },
            { $set: { status: 'terminated', termination: { at: now, reason: 'target_missed', explanation: 'The target wasn’t reached by the deadline', held }, ...(held > 0 && { refund: { status: 'notice', after: new Date(Date.now() + REFUND_NOTICE_MS), done: 0 } }) } }
          );
          await card(conv, 'item_terminated', `${item.title} missed its target (${money(item.raised)} of ${money(item.target)}). It was all or nothing, so everyone will be refunded after 24 hours.`, { item: String(item._id) });
        } else {
          await GroupItem.updateOne({ _id: item._id, status: 'active' }, { $set: { status: 'completed', completedAt: now } });
          await card(conv, 'item_completed', `${item.title} reached its deadline with ${money(item.raised)} raised.${item.autoTransfer ? '' : ` The money goes to ${payToText(item)}.`}`, { item: String(item._id) });
          await settleItem(item._id);
        }
        notify(conv);
      }
      for (const item of await GroupItem.find({ 'refund.status': 'notice', 'refund.after': { $lte: now } }).limit(10)) await runRefund(item);
      // Automatic transfers that had to wait (a dispute, a vote, a payout in progress).
      for (const item of await GroupItem.find({ 'transfer.status': 'waiting' }, '_id').limit(20).lean()) await settleItem(item._id);
    } catch (e) {
      console.error('[group finance sweeper]', e.message);
    }
  };
  setInterval(tick, 60_000);
  setTimeout(tick, 5_000);
}
