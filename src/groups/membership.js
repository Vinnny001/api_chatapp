import { Conversation, User, createMessage, createSystemMessage, pushNewMessage, userLabel } from '#shared';
import { HttpError } from '../middleware/errors.js';
import { broadcastConversation, broadcastMessage, emitToUser, removeUserFromConversation } from '../realtime.js';
import { tellAdmins } from '../staff.js';
import { ownDocs } from './docs.js';
import {
  DISPUTE_LABELS,
  GROUP_FINANCE_UPDATE,
  OPEN_DISPUTE,
  card,
  financeMatters,
  financeOf,
  groupFor,
  has,
  leadTitle,
  leadWord,
  namesOf,
  notify,
  objectId,
  sid,
  text,
  exitHooks,
} from './finance.js';
import { Contribution, GroupDeparture, GroupDispute, GroupFinance, GroupItem, GroupVote, GroupWithdrawal } from './models.js';

// Who can leave a group with payments, and how money roles change hands (the user's rules):
//   - The admin in charge (acting before payments are approved, officiating after) can't leave or
//     be removed. They hand the role to another group admin (every other group admin, the new one
//     included, must accept), or ask to leave with a reason: that becomes a dispute and the
//     longest-serving other admin takes over as acting at once. An officiating admin can also step
//     down to acting first. A group with only one admin can't lose it.
//   - The treasurer and signatories can't leave or be removed directly: they step down (or the
//     admin in charge asks to remove them) with a reason and an optional document. That becomes a
//     dispute; the ChatApp team decides, then members vote in a replacement.
//   - Nobody leaves or is removed while a dispute is open, or while in an active chama.
//   - Leaving yourself: tick a box (optional note); you can raise a dispute within 72 hours.
//   - Removing a member: the admin gives a reason; a dispute opens automatically, dropped if it's
//     not decided within 5 days (weekends count).
// Groups that never asked for payments are untouched: people leave and are removed as before.

const HOUR = 3600_000;
const DISPUTE_WINDOW_MS = 72 * HOUR;
const REMOVAL_DUE_MS = 5 * 24 * HOUR;
const HANDOVER_MS = 72 * HOUR;
export const EXIT_TYPES = ['role_exit', 'role_removal', 'admin_exit', 'member_removal'];

const label = async (ids) => {
  const users = await User.find({ _id: { $in: ids.filter(Boolean) } }, 'username phone').lean();
  const m = new Map(users.map((u) => [String(u._id), userLabel(u)]));
  return (id) => m.get(sid(id)) || 'Someone';
};
async function postSystem(conv, words) {
  const { message } = await createSystemMessage(conv, words);
  broadcastMessage(message, conv);
}
const roleOf = (f, id) => (sid(f.officiatingAdmin) === sid(id) ? 'lead' : sid(f.treasurer) === sid(id) ? 'treasurer' : has(f.signatories, id) ? 'signatory' : null);
const titleWord = (f) => leadWord(f); // 'officiating admin' only once payments are approved and their ID is verified
const otherAdmins = (conv, userId, officialIds = []) =>
  conv.participants.filter((p) => p.role === 'admin' && sid(p.user) !== sid(userId) && !officialIds.includes(sid(p.user))).sort((a, b) => a.joinedAt - b.joinedAt);

/** A money role became empty: lock withdrawals when there's no treasurer or no signatory left, cancel open requests. */
async function afterRoleLeft(conv, f, userId, role) {
  const $set = {};
  const $pull = {};
  if (role === 'treasurer') $set.treasurer = null;
  if (role === 'signatory') $pull.signatories = f.signatories.find((x) => sid(x) === sid(userId));
  const signatoriesLeft = f.signatories.filter((x) => sid(x) !== sid(userId) || role !== 'signatory').length;
  const treasurerLeft = role === 'treasurer' ? null : f.treasurer;
  if (f.state === 'active' && (!treasurerLeft || !signatoriesLeft)) $set.state = 'active_locked';
  if (f.rolesState === 'done') $set.rolesState = 'none';
  await GroupFinance.updateOne({ _id: f._id }, { ...(Object.keys($set).length && { $set }), ...(Object.keys($pull).length && { $pull }) });
  // Requests made with the old approvers aren't paid: the treasurer asks again.
  await GroupWithdrawal.updateMany({ conversation: conv._id, status: { $in: ['requested', 'waiting'] } }, { $set: { status: 'rejected', resultNote: 'Cancelled: the money roles changed' } });
  return { locked: !treasurerLeft || !signatoriesLeft };
}

/** Takes someone out of the chat itself (after the ChatApp team agreed they leave). */
async function takeOutOfGroup(conv, userId, { kind, by, note }) {
  const fresh = await Conversation.findById(conv._id);
  if (!fresh?.member(userId)) return;
  fresh.participants = fresh.participants.filter((p) => sid(p.user) !== sid(userId));
  if (fresh.participants.length && !fresh.participants.some((p) => p.role === 'admin')) [...fresh.participants].sort((a, b) => a.joinedAt - b.joinedAt)[0].role = 'admin';
  await fresh.save();
  removeUserFromConversation(fresh._id, userId);
  await GroupDeparture.create({ conversation: fresh._id, user: userId, kind, by, note });
  const name = await label([userId]);
  await postSystem(fresh, `${name(userId)} left the group`);
  await broadcastConversation(fresh._id);
}

// ---------------------------------------------------------------- leaving and removal (chat routes)

/**
 * Called before someone leaves a group or is removed (routes/conversations.js). Throws when the
 * rules don't allow it; else returns what to run once they're out (or null: nothing to do).
 */
export async function checkDeparture(conv, targetId, actorId, body = {}) {
  if (conv.type !== 'group') return null;
  const target = await User.findById(targetId, 'official').lean();
  if (target?.official) return null; // the ChatApp team's account comes and goes freely
  const f = await GroupFinanceOf(conv);
  if (!financeMatters(f)) return null;
  const leaving = sid(targetId) === sid(actorId);
  const name = await label([targetId]);
  const role = roleOf(f, targetId);
  if (role === 'lead') {
    throw new HttpError(
      409,
      leaving
        ? `You’re the ${await titleWord(f)}: you can’t leave. Hand the role to another group admin first, or ask to leave with a reason (Group payments).`
        : `${name(targetId)} is the ${await titleWord(f)} and can’t be removed.`,
      undefined,
      'money_role'
    );
  }
  if (role) {
    throw new HttpError(
      409,
      leaving
        ? `You’re a ${role}: you can’t leave directly. Step down first with a reason (Group payments → Step down). The ChatApp team reviews it.`
        : `${name(targetId)} is a ${role} and can’t be removed here. The admin in charge can ask for it with a reason (Group payments → Remove from role); the ChatApp team decides.`,
      undefined,
      'money_role'
    );
  }
  if (await GroupDispute.exists({ conversation: conv._id, status: { $in: OPEN_DISPUTE } })) {
    throw new HttpError(409, leaving ? 'You can’t leave while a dispute is open in this group. Try again once the ChatApp team has decided.' : 'Nobody can be removed while a dispute is open in this group.', undefined, 'dispute_open');
  }
  const chama = await GroupItem.findOne({ conversation: conv._id, type: 'chama', status: 'active', members: targetId }, 'title').lean();
  if (chama) {
    throw new HttpError(409, `${leaving ? 'You’re' : `${name(targetId)} is`} in the active chama “${chama.title}”. Leaving waits until it ends (or the admin in charge ends it).`, undefined, 'in_chama');
  }
  const note = String(body.note || body.reason || '').trim().slice(0, 300);
  if (leaving && body.agree !== true) {
    throw new HttpError(400, 'Tick the box to confirm: money you paid in stays with the group, and you can raise a dispute within 72 hours of leaving.', undefined, 'leave_agree');
  }
  if (!leaving && note.length < 10) throw new HttpError(400, 'Give the reason for removing them (at least 10 characters). It opens a dispute the ChatApp team reviews.', undefined, 'removal_reason');
  const documents = !leaving && body.documents?.length ? await ownDocs(actorId, body.documents.slice(0, 5), 'dispute') : [];
  return () => afterDeparture(conv, f, targetId, actorId, { leaving, note, documents });
}
const GroupFinanceOf = async (conv) => GroupFinance.findOne({ conversation: conv._id }).lean();

async function afterDeparture(conv, f, userId, actorId, { leaving, note, documents }) {
  const now = new Date();
  const dep = await GroupDeparture.create({ conversation: conv._id, user: userId, kind: leaving ? 'left' : 'removed', by: actorId, note, disputeUntil: leaving ? new Date(+now + DISPUTE_WINDOW_MS) : undefined });
  // A chama that hasn't started: they're no longer in it.
  await GroupItem.updateMany({ conversation: conv._id, type: 'chama', status: 'pending', members: userId }, { $pull: { members: userId, accepted: userId } });
  // Bill shares they hadn't paid go to the bill's shared balance, open to everyone in the group.
  for (const bill of await GroupItem.find({ conversation: conv._id, type: 'bill', status: 'active', participants: userId })) {
    const paid = await Contribution.exists({ item: bill._id, user: userId, shared: { $ne: true }, status: { $in: ['completed', 'pending'] } });
    if (paid) continue;
    await GroupItem.updateOne({ _id: bill._id }, { $pull: { participants: userId }, $inc: { openBalance: bill.share } });
    await card(conv, 'bill_shared', `${(await label([userId]))(userId)}’s unpaid share of ${bill.title} (KES ${bill.share.toLocaleString('en-KE')}) moved to the bill’s shared balance. Anyone in the group can pay towards it.`, { item: String(bill._id) });
  }
  // Open votes: only current members count.
  await GroupVote.updateMany({ conversation: conv._id, status: 'open' }, { $pull: { eligible: userId, responses: { user: userId } } });
  // A handover to or from them ends.
  if (f.handover && (sid(f.handover.to) === sid(userId) || has(f.handover.accepted, userId))) await GroupFinance.updateOne({ _id: f._id }, { $unset: { handover: 1 } });

  const name = await label([userId, actorId]);
  if (leaving) {
    await card(conv, 'member_left', `${name(userId)} left the group${note ? `: “${note}”` : ''}. Money they paid in stays with the group. They can raise a dispute about the group’s money within 72 hours.`);
  } else {
    const d = await GroupDispute.create({
      conversation: conv._id,
      raisedBy: actorId,
      type: 'member_removal',
      subject: { user: userId, by: actorId },
      description: note,
      documents,
      dueAt: new Date(+now + REMOVAL_DUE_MS),
    });
    await GroupDeparture.updateOne({ _id: dep._id }, { $set: { dispute: d._id } });
    await card(conv, 'member_removed', `${name(actorId)} removed ${name(userId)}: “${note}”. A dispute is open for 5 days so the ChatApp team can check it; ${name(userId)} can add their side. Until it’s decided, withdrawals are paused and nobody else can leave or be removed.`);
    emitToUser(userId, GROUP_FINANCE_UPDATE, { departed: String(conv._id) });
    tellAdmins('groups');
  }
  notify(conv);
}

/** Making someone a group admin or not: the admin in charge stays an admin; the treasurer never is one. */
export async function checkRoleChange(conv, targetId, role) {
  if (conv.type !== 'group') return;
  const f = await GroupFinanceOf(conv);
  if (!f) return;
  if (role === 'member' && sid(f.officiatingAdmin) === sid(targetId) && financeMatters(f)) {
    throw new HttpError(409, `They’re the ${await titleWord(f)} and must stay an admin. They can hand the role over first.`, undefined, 'money_role');
  }
  if (role === 'admin' && sid(f.treasurer) === sid(targetId)) throw new HttpError(409, 'The treasurer can’t be a group admin (separation of duties).', undefined, 'money_role');
}

// ---------------------------------------------------------------- the admin in charge: step down, hand over, leave

export async function stepDownToActing(userId, conversationId) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (sid(f.officiatingAdmin) !== sid(userId)) throw new HttpError(403, 'Only the officiating admin can step down');
  if ((await leadTitle(f)) !== 'officiating') throw new HttpError(409, 'You’re the acting admin already (you become officiating once payments are on and your ID is verified)');
  await GroupFinance.updateOne({ _id: f._id }, { $set: { leadTitle: 'acting' } });
  const name = await label([userId]);
  await card(conv, 'lead_stepped_down', `${name(userId)} stepped down as officiating admin and is now the acting admin until they hand the role to another group admin.`);
  notify(conv);
}

export async function proposeHandover(userId, conversationId, { to }) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (sid(f.officiatingAdmin) !== sid(userId)) throw new HttpError(403, 'Only the admin in charge can hand the role over');
  if ((await leadTitle(f)) === 'officiating') throw new HttpError(409, 'Step down to acting admin first, then hand over');
  if (f.handover && f.handover.expiresAt > new Date()) throw new HttpError(409, 'A handover is already waiting for the admins');
  const target = objectId(to, 'admin');
  if (target === sid(userId)) throw new HttpError(400, 'Choose another admin');
  if (conv.member(target)?.role !== 'admin') throw new HttpError(400, 'Only a group admin can take the role. Make them an admin first.');
  if (sid(f.treasurer) === target) throw new HttpError(400, 'The treasurer can’t be the admin in charge');
  if ((await User.findById(target, 'official').lean())?.official) throw new HttpError(400, 'Choose a member of the group');
  await GroupFinance.updateOne({ _id: f._id }, { $set: { handover: { to: target, by: userId, at: new Date(), accepted: [], expiresAt: new Date(Date.now() + HANDOVER_MS) } } });
  const name = await label([userId, target]);
  await card(conv, 'handover_proposed', `${name(userId)} (${await titleWord(f)}) proposed ${name(target)} to take over. Every other group admin, ${name(target)} included, must accept within 72 hours.`);
  for (const p of otherAdmins(conv, userId)) emitToUser(p.user, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), handover: true });
  notify(conv);
}

export async function respondHandover(userId, conversationId, { accept }) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  const h = f.handover;
  if (!h || h.expiresAt < new Date()) throw new HttpError(409, 'There’s no handover waiting');
  if (sid(h.by) === sid(userId)) {
    if (accept) throw new HttpError(400, 'You proposed it');
    await GroupFinance.updateOne({ _id: f._id }, { $unset: { handover: 1 } });
    await card(conv, 'handover_cancelled', 'The handover was cancelled.');
    return notify(conv);
  }
  if (conv.member(userId)?.role !== 'admin') throw new HttpError(403, 'Only group admins decide this');
  const name = await label([userId, h.to, h.by]);
  if (!accept) {
    await GroupFinance.updateOne({ _id: f._id }, { $unset: { handover: 1 } });
    await card(conv, 'handover_declined', `${name(userId)} didn’t accept ${name(h.to)} taking over. ${name(h.by)} stays in charge.`);
    return notify(conv);
  }
  await GroupFinance.updateOne({ _id: f._id }, { $addToSet: { 'handover.accepted': userId } });
  const fresh = await financeOf(conv);
  const needed = otherAdmins(conv, h.by).map((p) => sid(p.user));
  if (!needed.every((id) => has(fresh.handover?.accepted, id))) return notify(conv);
  // Everyone agreed: hand over. (A signatory taking over leaves that role: separation of duties.)
  await GroupFinance.updateOne({ _id: f._id }, { $set: { officiatingAdmin: h.to }, $unset: { handover: 1, leadTitle: 1 } });
  const title = await leadTitle(await financeOf(conv)); // officiating only if payments are on and their ID is verified
  if (has(fresh.signatories, h.to)) await afterRoleLeft(conv, await financeOf(conv), h.to, 'signatory');
  await card(conv, 'handover_done', `${name(h.to)} is now the ${title} admin (every admin agreed). ${name(h.by)} is an ordinary admin again.`);
  notify(conv);
}

/** The admin in charge asks to leave with a reason: a dispute; the longest-serving other admin is acting at once. */
export async function requestLeadExit(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (sid(f.officiatingAdmin) !== sid(userId)) throw new HttpError(403, 'Only the admin in charge uses this');
  const officials = (await User.find({ official: true }, '_id').lean()).map((u) => String(u._id));
  const next = otherAdmins(conv, userId, officials).find((p) => sid(p.user) !== sid(f.treasurer));
  if (!next) throw new HttpError(409, 'You’re the only admin, so you can’t leave. Make another member an admin first, then hand over or ask again.');
  if (await GroupDispute.exists({ conversation: conv._id, type: 'admin_exit', 'subject.user': userId, status: { $in: OPEN_DISPUTE } })) throw new HttpError(409, 'You’ve already asked to leave');
  const reason = text(b.reason, 10, 1000, 'Reason');
  const documents = await ownDocs(userId, (b.documents || []).slice(0, 5), 'dispute');
  await GroupFinance.updateOne({ _id: f._id }, { $set: { officiatingAdmin: next.user, leadTitle: 'acting' }, $unset: { handover: 1 } });
  if (has(f.signatories, next.user)) await afterRoleLeft(conv, await financeOf(conv), next.user, 'signatory');
  await GroupDispute.create({ conversation: conv._id, raisedBy: userId, type: 'admin_exit', subject: { user: userId, role: 'lead', by: userId, leaveGroup: true }, description: reason, documents });
  const name = await label([userId, next.user]);
  await card(conv, 'lead_exit', `${name(userId)} (${await titleWord(f)}) asked to leave: “${reason}”. ${name(next.user)} is now the acting admin and adds their side to the dispute. The ChatApp team decides; withdrawals are paused until then.`);
  emitToUser(next.user, GROUP_FINANCE_UPDATE, { conversationId: String(conv._id), nowActing: true });
  tellAdmins('groups');
  notify(conv);
}

// ---------------------------------------------------------------- treasurer and signatories: step down, be removed

export async function requestRoleExit(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  const role = roleOf(f, userId);
  if (role !== 'treasurer' && role !== 'signatory') throw new HttpError(403, 'Only the treasurer or a signatory can step down this way');
  return openRoleDispute(conv, f, { userId, by: userId, role, type: 'role_exit', b });
}

export async function requestRoleRemoval(userId, conversationId, b) {
  const conv = await groupFor(conversationId, userId);
  const f = await financeOf(conv);
  if (sid(f.officiatingAdmin) !== sid(userId)) throw new HttpError(403, 'Only the admin in charge can ask to remove a treasurer or signatory');
  const target = objectId(b.user, 'member');
  const role = roleOf(f, target);
  if (role !== 'treasurer' && role !== 'signatory') throw new HttpError(400, 'They’re not the treasurer or a signatory');
  return openRoleDispute(conv, f, { userId: target, by: userId, role, type: 'role_removal', b });
}

async function openRoleDispute(conv, f, { userId, by, role, type, b }) {
  if (await GroupDispute.exists({ conversation: conv._id, type: { $in: ['role_exit', 'role_removal'] }, 'subject.user': userId, status: { $in: OPEN_DISPUTE } })) {
    throw new HttpError(409, 'There’s already a request about this role with the ChatApp team');
  }
  const reason = text(b.reason, 10, 1000, 'Reason');
  const documents = await ownDocs(by, (b.documents || []).slice(0, 5), 'dispute');
  const leaveGroup = b.leaveGroup === true;
  await GroupDispute.create({ conversation: conv._id, raisedBy: by, type, subject: { user: userId, role, by, leaveGroup }, description: reason, documents });
  const name = await label([userId, by]);
  await card(
    conv,
    type,
    type === 'role_exit'
      ? `${name(userId)} (${role}) asked to step down${leaveGroup ? ' and leave the group' : ''}: “${reason}”. The ChatApp team decides; withdrawals are paused until then.`
      : `${name(by)} asked to remove ${name(userId)} as ${role}${leaveGroup ? ' and from the group' : ''}: “${reason}”. ${name(userId)} can add their side. The ChatApp team decides; withdrawals are paused until then.`
  );
  tellAdmins('groups');
  notify(conv);
}

// ---------------------------------------------------------------- what the ChatApp team's decision does

/** "Resolve" on one of the system's disputes (resolveDispute). "Dismiss" leaves things as they were. */
exitHooks.apply = async (conv, d, staffId, action) => {
  const f = await financeOf(conv);
  const userId = d.subject?.user;
  const name = await label([userId]);
  if (d.type === 'role_exit' || d.type === 'role_removal') {
    const role = roleOf(f, userId);
    if (role === 'treasurer' || role === 'signatory') {
      const { locked } = await afterRoleLeft(conv, f, userId, role);
      await card(
        conv,
        'role_left',
        `${name(userId)} is no longer ${role === 'treasurer' ? 'the treasurer' : 'a signatory'} (ChatApp team decision). ${locked ? 'Withdrawals are locked until members vote in a replacement: the admin in charge proposes one.' : 'Withdrawals continue with the remaining approvers; the admin in charge can propose a replacement.'}`
      );
    }
    if (d.subject?.leaveGroup) await takeOutOfGroup(conv, userId, { kind: d.type === 'role_exit' ? 'left' : 'removed', by: d.subject.by, note: d.description });
  }
  if (d.type === 'admin_exit') {
    await takeOutOfGroup(conv, userId, { kind: 'left', by: userId, note: d.description });
    // The one who took over is no longer only standing in: officiating once their ID is verified.
    await GroupFinance.updateOne({ _id: f._id, leadTitle: 'acting' }, { $unset: { leadTitle: 1 } });
  }
  if (d.type === 'member_removal' && action?.type === 'reinstate') {
    const fresh = await Conversation.findById(conv._id);
    if (fresh && !fresh.member(userId)) {
      const now = new Date();
      fresh.participants.push({ user: userId, joinedAt: now, lastReadAt: now, lastDeliveredAt: now });
      await fresh.save();
      await postSystem(fresh, `${name(userId)} was added back to the group (ChatApp team decision)`);
      await broadcastConversation(fresh._id, { join: [String(userId)] });
    }
  }
};

// ---------------------------------------------------------------- statements, people who left, the ChatApp account

/** The people involved add their side (and documents): who raised it, who it's about, the admin in charge. */
export async function respondToDispute(userId, disputeId, b) {
  const d = await GroupDispute.findById(objectId(disputeId, 'dispute'));
  if (!d) throw new HttpError(404, 'Dispute not found');
  if (!OPEN_DISPUTE.includes(d.status)) throw new HttpError(409, 'This dispute is already decided');
  const conv = await Conversation.findById(d.conversation);
  const f = await financeOf(conv);
  const allowed = sid(d.raisedBy) === sid(userId) || sid(d.subject?.user) === sid(userId) || (sid(f.officiatingAdmin) === sid(userId) && conv.member(userId));
  if (!allowed) throw new HttpError(403, 'Only the people involved can add to this dispute');
  const words = text(b.text, 5, 1000, 'Your statement');
  const documents = await ownDocs(userId, (b.documents || []).slice(0, 5), 'dispute');
  await GroupDispute.updateOne({ _id: d._id }, { $push: { responses: { user: userId, text: words, documents, at: new Date() } } });
  tellAdmins('groups');
  notify(conv);
}

/** Groups I left (or was removed from) recently: a dispute can still be raised, or answered. */
export async function myDepartures(userId) {
  const since = new Date(Date.now() - 6 * 24 * HOUR);
  const list = await GroupDeparture.find({ user: userId, createdAt: { $gte: since } }).sort({ createdAt: -1 }).lean();
  const convs = await Conversation.find({ _id: { $in: list.map((x) => x.conversation) } }, 'name').lean();
  const disputes = await GroupDispute.find({ $or: [{ _id: { $in: list.map((x) => x.dispute).filter(Boolean) } }, { raisedBy: userId, conversation: { $in: list.map((x) => x.conversation) } }] }).lean();
  const gname = new Map(convs.map((c) => [String(c._id), c.name || 'Group']));
  return list
    .map((x) => {
      const open = disputes.filter((d) => sid(d.conversation) === sid(x.conversation) && OPEN_DISPUTE.includes(d.status));
      const about = open.find((d) => sid(d.subject?.user) === sid(userId));
      return {
        id: String(x._id),
        conversationId: String(x.conversation),
        group: gname.get(String(x.conversation)) || 'Group',
        kind: x.kind,
        at: x.createdAt,
        canDispute: x.kind === 'left' && x.disputeUntil > new Date() && !open.some((d) => sid(d.raisedBy) === sid(userId)),
        disputeUntil: x.disputeUntil || null,
        dispute: about ? { id: String(about._id), type: about.type, label: DISPUTE_LABELS[about.type], dueAt: about.dueAt || null, responses: (about.responses || []).length } : null,
      };
    })
    .filter((x) => x.canDispute || x.dispute);
}

/** May someone who's no longer in the group raise a dispute about it? (72 hours after leaving) */
exitHooks.departedMayDispute = departedMayDispute;
export async function departedMayDispute(userId, conversationId) {
  return !!(await GroupDeparture.exists({ conversation: conversationId, user: userId, kind: 'left', disputeUntil: { $gt: new Date() } }));
}

/** The ChatApp team's own account joins a group with an open dispute (to talk to people, run polls). */
export async function bringChatApp(staffId, disputeId, { leave = false } = {}) {
  const d = await GroupDispute.findById(objectId(disputeId, 'dispute'));
  if (!d) throw new HttpError(404, 'Dispute not found');
  const official = await User.findOne({ official: true }, '_id username').lean();
  if (!official) throw new HttpError(409, 'The ChatApp account isn’t set up yet (scripts/official-account.js)');
  const conv = await Conversation.findById(d.conversation);
  if (!conv) throw new HttpError(404, 'Group not found');
  const now = new Date();
  if (leave) {
    if (!conv.member(official._id)) return { joined: false };
    conv.participants = conv.participants.filter((p) => sid(p.user) !== sid(official._id));
    await conv.save();
    removeUserFromConversation(conv._id, official._id);
    await postSystem(conv, 'ChatApp left the group');
    await broadcastConversation(conv._id);
    return { joined: false };
  }
  if (!OPEN_DISPUTE.includes(d.status)) throw new HttpError(409, 'The dispute is already decided');
  if (!conv.member(official._id)) {
    conv.participants.push({ user: official._id, joinedAt: now, lastReadAt: now, lastDeliveredAt: now });
    await conv.save();
    await postSystem(conv, `ChatApp joined the group to help resolve the dispute (${DISPUTE_LABELS[d.type]})`);
    await broadcastConversation(conv._id, { join: [String(official._id)] });
  }
  return { joined: true };
}

// ---------------------------------------------------------------- ChatApp staff speaking as ChatApp

const officialAccount = async () => {
  const official = await User.findOne({ official: true }, '_id').lean();
  if (!official) throw new HttpError(409, 'The ChatApp account isn’t set up yet (scripts/official-account.js)');
  return official;
};

/**
 * A ChatApp admin sends a message or a poll as ChatApp, to a group or to one person. It's a
 * server-made message (like group payment cards): from the ChatApp account, so people see it comes
 * from ChatApp; not end-to-end encrypted. In a group, the ChatApp account joins first if needed.
 * body: { group | user, text, poll: { question, options: [..], multiple } }
 */
export async function sendAsChatApp(staffId, body) {
  const official = await officialAccount();
  const textBody = String(body.text || '').trim();
  const poll = body.poll?.question ? { question: text(body.poll.question, 3, 300, 'Poll question'), options: (body.poll.options || []).map((o) => String(o || '').trim()).filter(Boolean).slice(0, 12), multiple: !!body.poll.multiple } : null;
  if (poll && poll.options.length < 2) throw new HttpError(400, 'A poll needs at least 2 options');
  if (!poll && (textBody.length < 1 || textBody.length > 4000)) throw new HttpError(400, 'Write the message (up to 4,000 characters)');
  let conv;
  if (body.group) {
    conv = await Conversation.findById(objectId(body.group, 'group'));
    if (!conv || conv.type !== 'group') throw new HttpError(404, 'Group not found');
    if (!conv.member(official._id)) {
      const now = new Date();
      conv.participants.push({ user: official._id, joinedAt: now, lastReadAt: now, lastDeliveredAt: now });
      await conv.save();
      await postSystem(conv, 'ChatApp joined the group');
      await broadcastConversation(conv._id, { join: [String(official._id)] });
    }
  } else {
    const userId = objectId(body.user, 'user');
    if (!(await User.exists({ _id: userId }))) throw new HttpError(404, 'User not found');
    const directKey = [String(official._id), userId].sort().join(':');
    conv = await Conversation.findOne({ directKey });
    if (!conv) {
      try {
        conv = await Conversation.create({ type: 'direct', directKey, createdBy: official._id, participants: [{ user: official._id }, { user: userId }] });
      } catch (e) {
        if (e.code !== 11000) throw e;
        conv = await Conversation.findOne({ directKey });
      }
      await broadcastConversation(conv._id, { join: [String(official._id), userId] });
    }
  }
  const { message } = await createMessage({ conversation: conv, senderId: official._id, type: poll ? 'poll' : 'text', text: poll ? '' : textBody, poll: poll || undefined });
  broadcastMessage(message, conv);
  pushNewMessage(message, conv);
  return { conversationId: String(conv._id), messageId: String(message._id) };
}
