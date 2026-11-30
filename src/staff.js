import { User } from '#shared';
import { emitToUser } from './realtime.js';
import { SupportTicket } from './models/SupportTicket.js';
import { AdminLog } from './models/AdminLog.js';

// The support team (the admins) and the users they talk to: live updates for the admin page,
// and messages from "ChatApp Support" that arrive in the user's Help → Support requests.

export const SUPPORT_UPDATE = 'support:update'; // { id } to the user and the admins
export const ADMIN_UPDATE = 'admin:update'; // { what } to the admins: something to review

const adminEmails = () =>
  (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

export async function adminUsers() {
  const emails = adminEmails();
  return emails.length ? User.find({ email: { $in: emails } }, '_id').lean() : [];
}

/** A support request changed: its user and every admin see it at once. */
export async function tellTicket(ticket) {
  emitToUser(ticket.user, SUPPORT_UPDATE, { id: String(ticket._id) });
  for (const a of await adminUsers()) emitToUser(a._id, SUPPORT_UPDATE, { id: String(ticket._id) });
}

/** Something new for the admins (a report): their admin page and badge update at once. */
export async function tellAdmins(what) {
  for (const a of await adminUsers()) emitToUser(a._id, ADMIN_UPDATE, { what });
}

/**
 * A message from ChatApp Support to a user (a warning, the outcome of their report...): it
 * arrives in their Help → Support requests, marked unread, and they can reply to it.
 */
export async function sendNotice(userId, { subject, text, author, topic = 'account' }) {
  const ticket = await SupportTicket.create({
    user: userId,
    topic,
    subject: subject.slice(0, 120),
    state: 'answered', // (waiting for the user, if they want to answer)
    seenByUser: false,
    messages: [{ from: 'support', author, text: text.slice(0, 4000) }],
  });
  tellTicket(ticket).catch(() => {});
  return ticket;
}

/** What an admin did (the admin page's activity log). */
export function logAction(adminId, action, { user, report, details } = {}) {
  return AdminLog.create({ admin: adminId, action, user, report, details: details ? String(details).slice(0, 500) : undefined }).catch(() => null);
}
