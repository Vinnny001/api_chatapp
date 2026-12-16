import mongoose from 'mongoose';

// Shapes sent to clients. Both services use these so REST and socket payloads match exactly.

export const USER_FIELDS = 'username phone email avatarUrl about lastSeen settings blocked official';
export const REPLY_POPULATE = { path: 'replyTo', select: 'sender type text media deletedForEveryone viewOnce poll.question e2ee.epoch' };

export const isObjectId = (v) => v instanceof mongoose.Types.ObjectId;
export const idOf = (v) => (v == null ? null : String(v._id ?? v));
export const sameId = (a, b) => a != null && b != null && idOf(a) === idOf(b);

/**
 * What others may see of a user. The registered name stays private (the app shows the name
 * the viewer saved them under, else the username, else the phone number). The phone number
 * is shared only by people without a username or who chose to show it; the email only when
 * the user chose to. People who already have the number (address book) get it on their device.
 */
export function publicUser(u, { self = false, hideLastSeen = false } = {}) {
  if (!u) return null;
  if (isObjectId(u)) return { id: idOf(u) };
  const showLastSeen = u.settings?.showLastSeen !== false;
  const showPhone = !!u.settings?.showPhone;
  const showEmail = !!u.settings?.showEmail;
  const out = {
    id: idOf(u),
    username: u.username || null,
    avatarUrl: u.avatarUrl ?? null,
    about: u.about ?? '',
    // Like WhatsApp, it goes both ways: hiding your last seen also hides everyone else's from you.
    lastSeen: self || (showLastSeen && !hideLastSeen) ? u.lastSeen ?? null : null,
  };
  if (u.official) out.official = true; // the ChatApp team's account
  if (self || !u.username || showPhone) out.phone = u.phone;
  if (self || showEmail) out.email = u.email;
  if (self) {
    out.name = u.name;
    out.emailVerified = u.emailVerified !== false;
    out.gender = u.gender;
    out.settings = { showLastSeen, showPhone, showEmail, shareGroupActivity: u.settings?.shareGroupActivity !== false };
  }
  return out;
}

function replyPreview(r) {
  if (!r) return null;
  if (isObjectId(r)) return { id: idOf(r) };
  return {
    id: idOf(r),
    sender: idOf(r.sender),
    type: r.type,
    text: r.deletedForEveryone ? '' : r.type === 'poll' ? `📊 ${r.poll?.question || 'Poll'}` : (r.text || '').slice(0, 200),
    mediaName: r.deletedForEveryone ? undefined : r.media?.name,
    mediaUrl: !r.deletedForEveryone && !r.viewOnce && r.type === 'image' ? r.media?.url : undefined,
    ...(r.viewOnce && { viewOnce: true }),
    ...(r.e2ee?.epoch != null && { e2ee: true }), // the app shows its own decrypted copy
    deletedForEveryone: !!r.deletedForEveryone,
  };
}

/** Media details; view-once media never carries its url (it's fetched once, on opening). */
function serializeMedia(m) {
  const media = { ...(m.media.toObject?.() ?? m.media) };
  if (m.viewOnce) delete media.url;
  return media;
}

export function serializePoll(p) {
  return {
    question: p.question,
    options: (p.options || []).map((o) => ({ id: o.id, text: o.text })),
    multiple: !!p.multiple,
    votes: (p.votes || []).map((v) => ({ user: idOf(v.user), option: v.option })),
  };
}

/**
 * viewerId is optional: without it the per-user "starred" flag is left out, so a payload
 * broadcast to a whole room never overwrites each client's own value.
 */
export function serializeMessage(m, viewerId) {
  if (!m) return null;
  const deleted = !!m.deletedForEveryone;
  const out = {
    id: idOf(m),
    conversationId: idOf(m.conversation),
    sender: idOf(m.sender),
    clientId: m.clientId ?? null,
    type: m.type,
    text: deleted ? '' : m.text || '',
    media: deleted || (!m.media?.url && !m.viewOnce) || !m.media ? null : serializeMedia(m),
    replyTo: replyPreview(m.replyTo),
    forwarded: !!m.forwarded,
    call: m.call?.kind
      ? {
          kind: m.call.kind,
          status: m.call.status,
          duration: m.call.duration || 0,
          ...(m.call.group && { group: true, participants: (m.call.participants || []).map(idOf) }),
        }
      : null,
    ...(m.payment?.kind && { payment: { kind: m.payment.kind, amount: m.payment.amount || 0, currency: m.payment.currency || 'KES', from: idOf(m.payment.from), to: idOf(m.payment.to), note: m.payment.note || '', txn: m.payment.txn, ...(m.payment.kind === 'group' && { event: m.payment.event, text: m.payment.text || '', item: m.payment.item || null }) } }),
    reactions: (m.reactions || []).map((r) => ({ user: idOf(r.user), emoji: r.emoji })),
    mentions: (m.mentions || []).map(idOf),
    ...(m.e2ee?.ciphertext && !deleted && { e2ee: { ciphertext: m.e2ee.ciphertext, epoch: m.e2ee.epoch, device: idOf(m.e2ee.device) } }),
    ...(m.viewOnce && { viewOnce: true, openedBy: (m.openedBy || []).map(idOf) }),
    ...(m.poll?.options?.length && !deleted && { poll: serializePoll(m.poll) }),
    deletedForEveryone: deleted,
    ...(m.uploading && !deleted && { uploading: true }), // its file is still on the way
    editedAt: m.editedAt ?? null,
    expiresAt: m.expiresAt ?? null,
    createdAt: m.createdAt,
  };
  if (viewerId) out.starred = (m.starredBy || []).some((u) => sameId(u, viewerId));
  // Edited while scheduled: for the sender's eyes only.
  if (m.editedBeforeSendAt && viewerId && sameId(m.sender, viewerId)) out.editedBeforeSendAt = m.editedBeforeSendAt;
  return out;
}

const MEDIA_LABELS = { image: '📷 Photo', video: '🎥 Video', voice: '🎤 Voice message', audio: '🎵 Audio' };

/** "@[label](id)" mention tokens as plain "@label" (notifications, previews). */
export const MENTION_TOKEN = /@\[([^\]\n]{1,80})\]\(([a-f0-9]{24})\)/g;
export const plainMentions = (text = '') => text.replace(MENTION_TOKEN, (_, label) => `@${label.replace(/^@/, '')}`);

/** One-line description of a message (notifications, "reacted to …"). */
export function messagePreview(message) {
  if (!message) return '';
  if (message.e2ee?.ciphertext) return '🔒 Message'; // only the recipients' devices can read it
  if (message.type === 'text' || message.type === 'system') return plainMentions(message.text || '');
  if (message.type === 'file') return `📄 ${message.media?.name || 'Document'}`;
  if (message.type === 'call') return message.call?.kind === 'video' ? '📹 Video call' : '📞 Voice call';
  if (message.type === 'payment' && message.payment?.kind === 'group') return `💰 ${message.payment.text || 'Group payments'}`;
  if (message.type === 'payment') return `💸 KES ${Number(message.payment?.amount || 0).toLocaleString('en-KE')}${message.payment?.note ? ` · ${message.payment.note}` : ''}`;
  if (message.type === 'poll') return `📊 ${message.poll?.question || 'Poll'}`;
  if (message.viewOnce) return message.type === 'video' ? '🎥 Video (view once)' : '📷 Photo (view once)';
  const label = MEDIA_LABELS[message.type] || 'Message';
  return message.text ? `${label}: ${message.text}` : label;
}

/** A group call in progress (the LiveKit room name stays on the server). */
export function serializeGroupCall(g) {
  if (!g?.id) return null;
  return {
    id: g.id,
    kind: g.kind,
    startedBy: idOf(g.startedBy),
    startedAt: g.startedAt,
    joined: (g.joined || []).map(idOf),
    keys: (g.keys || []).map((k) => ({ ciphertext: k.ciphertext, epoch: k.epoch, device: idOf(k.device) })),
  };
}

export function serializeReaction(r) {
  if (!r?.user) return null;
  return { user: idOf(r.user), emoji: r.emoji, messageId: idOf(r.message), preview: r.preview || '', at: r.at };
}

/** Who may edit a group's info and add people ('all' | 'admins'). */
export function groupPermissions(c) {
  return { editInfo: c.permissions?.editInfo || 'admins', addMembers: c.permissions?.addMembers || 'admins' };
}

export function serializeConversation(c, viewerId, { historyFrom = null } = {}) {
  const me = c.participants.find((p) => sameId(p.user, viewerId));
  const viewerHidesLastSeen = me?.user?.settings?.showLastSeen === false;
  const last = c.lastMessage && !isObjectId(c.lastMessage) ? c.lastMessage : null;
  // (A device that chose not to sync shows nothing from before it signed in.)
  const since = me ? Math.max(+me.joinedAt || 0, +me.clearedAt || 0, +historyFrom || 0) : 0;
  const lastVisible =
    last && +last.createdAt >= since && !(last.deletedFor || []).some((u) => sameId(u, viewerId));

  return {
    id: idOf(c),
    type: c.type,
    name: c.name ?? null,
    description: c.description ?? '',
    avatarUrl: c.avatarUrl ?? null,
    createdBy: idOf(c.createdBy),
    onlyAdminsCanSend: !!c.onlyAdminsCanSend,
    permissions: groupPermissions(c),
    approveJoins: !!c.approveJoins,
    // Only admins see that people are waiting to join.
    ...(me?.role === 'admin' && c.type === 'group' && { pendingJoins: (c.joinRequests || []).length }),
    disappearingSeconds: c.disappearingSeconds || 0,
    e2ee: !!c.mls?.enabled,
    lastReaction: serializeReaction(c.lastReaction),
    groupCall: serializeGroupCall(c.groupCall),
    // Pinned messages that still exist (populated by withConversationRefs).
    pinned: (c.pinned || [])
      .filter((p) => p.message && !isObjectId(p.message) && !p.message.deletedForEveryone)
      .map((p) => ({
        messageId: idOf(p.message),
        by: idOf(p.by),
        at: p.at,
        sender: idOf(p.message.sender),
        type: p.message.type,
        preview: messagePreview(p.message).slice(0, 140),
      })),
    participants: c.participants.map((p) => ({
      ...publicUser(p.user, { hideLastSeen: viewerHidesLastSeen && !sameId(p.user, viewerId) }),
      // Someone who blocked me: no photo, about or last seen for me (as on WhatsApp).
      ...((p.user?.blocked || []).some((id) => sameId(id, viewerId)) && { avatarUrl: null, about: '', lastSeen: null }),
      role: p.role,
      joinedAt: p.joinedAt,
      lastDeliveredAt: p.lastDeliveredAt,
      lastReadAt: p.lastReadAt,
    })),
    lastMessage: lastVisible ? serializeMessage(last, viewerId) : null,
    lastMessageAt: c.lastMessageAt,
    createdAt: c.createdAt,
    me: me
      ? {
          // One-to-one chat with someone I blocked.
          blocked:
            c.type === 'direct' &&
            c.participants.some((p) => !sameId(p.user, viewerId) && (me.user?.blocked || []).some((id) => sameId(id, p.user))),
          role: me.role,
          unreadMentions: me.unreadMentions || 0,
          pinned: !!me.pinned,
          muted: !!me.muted,
          archived: !!me.archived,
          unreadCount: me.unreadCount || 0,
          markedUnread: !!me.markedUnread,
          joinedAt: me.joinedAt,
          clearedAt: me.clearedAt ?? null,
        }
      : null,
  };
}
