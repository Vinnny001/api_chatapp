import { Router } from 'express';
import mongoose from 'mongoose';
import { z } from 'zod';
import { v2 as cloudinary } from 'cloudinary';
import { Conversation, Device, Message, User, config, isDisabled } from '#shared';
import { HttpError, handle } from '../middleware/errors.js';
import { disconnectUser } from '../realtime.js';
import { Report } from '../models/Report.js';
import { SupportTicket } from '../models/SupportTicket.js';
import { AdminLog } from '../models/AdminLog.js';
import { isAdminEmail } from '../admin.js';
import { logAction, sendNotice, tellAdmins } from '../staff.js';
import moneyAdmin, { walletSummary } from '../money/admin.js';
import groupsAdmin from '../groups/admin.js';

// The admin page: numbers, accounts, reports and what the admins did. It shows who uses the
// app and what was reported, never anyone's private chats (only the messages attached to a
// report, as the reporter's app sent them).

const DAY = 24 * 3600 * 1000;
const router = Router();

/** Only accounts listed in ADMIN_EMAILS. */
router.use(
  handle(async (req, _res, next) => {
    const me = await User.findById(req.userId, 'email').lean();
    if (!isAdminEmail(me?.email)) throw new HttpError(403, 'Admins only');
    next();
  })
);

const objectId = z.string().refine((v) => mongoose.isValidObjectId(v), 'Invalid id');
const dayKey = { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } };

/** Count per day for the last `days` days (oldest first, zero-filled). */
async function perDay(model, match, days) {
  const since = new Date(Date.now() - (days - 1) * DAY);
  since.setUTCHours(0, 0, 0, 0);
  const rows = await model.aggregate([{ $match: { ...match, createdAt: { $gte: since } } }, { $group: { _id: dayKey, n: { $sum: 1 } } }]);
  const byDay = new Map(rows.map((r) => [r._id, r.n]));
  return Array.from({ length: days }, (_, i) => {
    const d = new Date(since.getTime() + i * DAY).toISOString().slice(0, 10);
    return { day: d, count: byDay.get(d) || 0 };
  });
}

async function storageUsage() {
  if (!config.cloudinary.cloudName) return null;
  try {
    const u = await cloudinary.api.usage();
    return {
      plan: u.plan,
      storageMb: Math.round((u.storage?.usage || 0) / 1048576),
      bandwidthMb: Math.round((u.bandwidth?.usage || 0) / 1048576),
      creditsUsedPercent: u.credits?.used_percent ?? null,
    };
  } catch {
    return null;
  }
}

/** Accounts switched off right now (suspensions that ran out don't count). */
const disabledNow = () => ({ disabled: true, $or: [{ disabledUntil: { $exists: false } }, { disabledUntil: null }, { disabledUntil: { $gt: new Date() } }] });

/** What needs looking at: open reports and support requests waiting for an answer (the badge). */
router.get(
  '/pending',
  handle(async (_req, res) => {
    const [reports, support] = await Promise.all([Report.countDocuments({ status: 'open' }), SupportTicket.countDocuments({ state: 'open' })]);
    res.json({ reports, support });
  })
);

router.get(
  '/stats',
  handle(async (_req, res) => {
    const now = Date.now();
    const today = new Date(now - DAY);
    const week = new Date(now - 7 * DAY);
    const month = new Date(now - 30 * DAY);
    const notSystem = { type: { $nin: ['system', 'call'] } };
    const [
      users,
      newToday,
      newWeek,
      activeToday,
      activeWeek,
      activeMonth,
      unverified,
      disabled,
      suspended,
      groups,
      direct,
      messagesToday,
      messagesWeek,
      callsWeek,
      openReports,
      reportsWeek,
      openSupport,
      signups,
      messages,
      calls,
      reports,
      storage,
    ] = await Promise.all([
      User.countDocuments(),
      User.countDocuments({ createdAt: { $gte: today } }),
      User.countDocuments({ createdAt: { $gte: week } }),
      User.countDocuments({ lastSeen: { $gte: today } }),
      User.countDocuments({ lastSeen: { $gte: week } }),
      User.countDocuments({ lastSeen: { $gte: month } }),
      User.countDocuments({ emailVerified: false }),
      User.countDocuments({ ...disabledNow(), disabledUntil: { $exists: false } }),
      User.countDocuments({ disabled: true, disabledUntil: { $gt: new Date() } }),
      Conversation.countDocuments({ type: 'group' }),
      Conversation.countDocuments({ type: 'direct' }),
      Message.countDocuments({ ...notSystem, createdAt: { $gte: today } }),
      Message.countDocuments({ ...notSystem, createdAt: { $gte: week } }),
      Message.countDocuments({ type: 'call', createdAt: { $gte: week } }),
      Report.countDocuments({ status: 'open' }),
      Report.countDocuments({ createdAt: { $gte: week } }),
      SupportTicket.countDocuments({ state: 'open' }),
      perDay(User, {}, 14),
      perDay(Message, notSystem, 14),
      perDay(Message, { type: 'call' }, 14),
      perDay(Report, {}, 14),
      storageUsage(),
    ]);
    res.json({
      users: { total: users, newToday, newWeek, activeToday, activeWeek, activeMonth, unverified, disabled, suspended },
      chats: { groups, direct },
      messages: { today: messagesToday, week: messagesWeek },
      calls: { week: callsWeek },
      reports: { open: openReports, week: reportsWeek },
      support: { open: openSupport },
      series: { signups, messages, calls, reports },
      storage,
    });
  })
);

// ------------------------------------------------------------------ accounts

const statusOf = (u) => (!u.disabled ? 'active' : isDisabled(u) ? (u.disabledUntil ? 'suspended' : 'disabled') : 'active');

const userRow = (u, counts) => ({
  id: String(u._id),
  name: u.name,
  username: u.username || null,
  email: u.email,
  phone: u.phone,
  avatarUrl: u.avatarUrl || null,
  createdAt: u.createdAt,
  lastSeen: u.lastSeen,
  emailVerified: u.emailVerified !== false,
  status: statusOf(u),
  disabled: statusOf(u) !== 'active',
  disabledUntil: statusOf(u) === 'suspended' ? u.disabledUntil : null,
  admin: isAdminEmail(u.email),
  messages: counts?.get(String(u._id)) || 0,
  reports: 0,
});

const USER_LIST_FIELDS = 'name username email phone avatarUrl createdAt lastSeen emailVerified disabled disabledUntil';

/** Accounts: search by name, username, email or phone; filter; sort; 50 a page. */
router.get(
  '/users',
  handle(async (req, res) => {
    const q = String(req.query.q || '').trim();
    const and = [];
    if (q) {
      const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      and.push({ $or: [{ name: rx }, { username: rx }, { email: rx }, { phone: rx }] });
    }
    const f = req.query.filter;
    if (f === 'disabled') and.push(disabledNow());
    if (f === 'suspended') and.push({ disabled: true, disabledUntil: { $gt: new Date() } });
    if (f === 'unverified') and.push({ emailVerified: false });
    if (f === 'active') and.push({ lastSeen: { $gte: new Date(Date.now() - 7 * DAY) } });
    let reportedIds = null;
    if (f === 'reported') {
      reportedIds = await Report.distinct('reported');
      and.push({ _id: { $in: reportedIds } });
    }
    const filter = and.length ? { $and: and } : {};
    const sort = req.query.sort === 'lastSeen' ? { lastSeen: -1 } : req.query.sort === 'name' ? { name: 1 } : { createdAt: -1 };
    const page = Math.max(0, Number(req.query.page) || 0);
    const [total, users] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter, USER_LIST_FIELDS).sort(sort).skip(page * 50).limit(50).lean(),
    ]);
    const ids = users.map((u) => u._id);
    const [msgCounts, reportCounts] = await Promise.all([
      Message.aggregate([{ $match: { sender: { $in: ids } } }, { $group: { _id: '$sender', n: { $sum: 1 } } }]),
      Report.aggregate([{ $match: { reported: { $in: ids } } }, { $group: { _id: '$reported', n: { $sum: 1 } } }]),
    ]);
    const counts = new Map(msgCounts.map((r) => [String(r._id), r.n]));
    const reported = new Map(reportCounts.map((r) => [String(r._id), r.n]));
    res.json({
      total,
      page,
      hasMore: (page + 1) * 50 < total,
      users: users.map((u) => ({ ...userRow(u, counts), reports: reported.get(String(u._id)) || 0 })),
    });
  })
);

const personOut = (u) =>
  u
    ? { id: String(u._id), name: u.name, username: u.username || null, email: u.email, phone: u.phone, avatarUrl: u.avatarUrl || null, status: statusOf(u), disabled: statusOf(u) !== 'active', disabledUntil: statusOf(u) === 'suspended' ? u.disabledUntil : null }
    : null;

const reportBrief = (r) => ({ id: String(r._id), reason: r.reason, status: r.status, createdAt: r.createdAt, action: r.resolution?.action || null });

const logOut = (l, names) => ({
  id: String(l._id),
  action: l.action,
  details: l.details || '',
  at: l.createdAt,
  admin: names.get(String(l.admin)) || 'Admin',
  user: l.user ? { id: String(l.user), name: names.get(String(l.user)) || 'Deleted account' } : null,
  report: l.report ? String(l.report) : null,
});

async function namesFor(ids) {
  const list = await User.find({ _id: { $in: [...new Set(ids.filter(Boolean).map(String))] } }, 'name').lean();
  return new Map(list.map((u) => [String(u._id), u.name]));
}

/** One account in full: profile, activity, devices, reports about and by them, admin history. */
router.get(
  '/users/:id',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const u = await User.findById(id, `${USER_LIST_FIELDS} about blocked`).lean();
    if (!u) throw new HttpError(404, 'User not found');
    const [messages, messagesWeek, groups, directs, devices, about, by, blockedBy, log, tickets] = await Promise.all([
      Message.countDocuments({ sender: u._id }),
      Message.countDocuments({ sender: u._id, createdAt: { $gte: new Date(Date.now() - 7 * DAY) } }),
      Conversation.countDocuments({ type: 'group', 'participants.user': u._id }),
      Conversation.countDocuments({ type: 'direct', 'participants.user': u._id }),
      Device.find({ user: u._id, revokedAt: null }, 'name platform lastActiveAt createdAt signedOutAt').sort({ lastActiveAt: -1 }).limit(10).lean(),
      Report.find({ reported: u._id }).sort({ createdAt: -1 }).limit(50).lean(),
      Report.find({ reporter: u._id }).sort({ createdAt: -1 }).limit(20).lean(),
      User.countDocuments({ blocked: u._id }),
      AdminLog.find({ user: u._id }).sort({ createdAt: -1 }).limit(30).lean(),
      SupportTicket.countDocuments({ user: u._id }),
    ]);
    const names = await namesFor(log.map((l) => l.admin).concat([u._id]));
    res.json({
      user: {
        ...userRow(u),
        about: u.about || '',
        messages,
        messagesWeek,
        groups,
        directs,
        blockedBy,
        blocks: u.blocked?.length || 0,
        supportRequests: tickets,
        wallet: await walletSummary(u._id),
        devices: devices.map((d) => ({ name: d.name || 'Device', platform: d.platform || null, lastActiveAt: d.lastActiveAt || d.createdAt, signedOut: !!d.signedOutAt })),
        reportsAbout: about.map(reportBrief),
        reportsBy: by.map(reportBrief),
        log: log.map((l) => logOut(l, names)),
      },
    });
  })
);

/** Switches an account off (for `days`, or until enabled) or back on. */
async function setAccess(adminId, userId, { disabled, days = null, reason = '' }) {
  const user = await User.findById(userId, 'email name');
  if (!user) throw new HttpError(404, 'User not found');
  if (isAdminEmail(user.email)) throw new HttpError(400, 'Admin accounts can not be disabled here');
  if (disabled) {
    const until = days ? new Date(Date.now() + days * DAY) : null;
    // (Their current sign-ins stop at once and don't come back when a suspension ends.)
    await User.updateOne(
      { _id: user._id },
      until ? { $set: { disabled: true, disabledUntil: until, sessionsValidAfter: new Date() } } : { $set: { disabled: true, sessionsValidAfter: new Date() }, $unset: { disabledUntil: 1 } }
    );
    disconnectUser(user._id);
    await logAction(adminId, days ? 'user.suspended' : 'user.disabled', { user: user._id, details: [days && `${days} day${days === 1 ? '' : 's'}`, reason].filter(Boolean).join(' · ') });
    return { disabled: true, disabledUntil: until };
  }
  await User.updateOne({ _id: user._id }, { $unset: { disabled: 1, disabledUntil: 1 } });
  await logAction(adminId, 'user.enabled', { user: user._id, details: reason });
  return { disabled: false, disabledUntil: null };
}

const accessSchema = z.object({
  disabled: z.boolean(),
  days: z.number().int().min(1).max(365).nullable().optional(),
  reason: z.string().trim().max(300).optional(),
  // Tell them (in their Help → Support requests), with this text.
  message: z.string().trim().max(2000).optional(),
});

/** Disable / suspend (days) / enable an account: signed out everywhere at once. */
router.post(
  '/users/:id/disable',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const body = accessSchema.parse(req.body);
    const out = await setAccess(req.userId, id, body);
    if (body.message) await sendNotice(id, { subject: body.disabled ? 'Your account' : 'Your account is active again', text: body.message, author: req.userId });
    res.json(out);
  })
);

/** Sign them out on every device (they can sign in again). */
router.post(
  '/users/:id/signout',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const user = await User.findById(id, 'email');
    if (!user) throw new HttpError(404, 'User not found');
    if (isAdminEmail(user.email)) throw new HttpError(400, 'Not for admin accounts');
    await User.updateOne({ _id: id }, { $set: { sessionsValidAfter: new Date() } });
    disconnectUser(id);
    await logAction(req.userId, 'user.signedOut', { user: id });
    res.json({ ok: true });
  })
);

/** Confirm their email by hand (they couldn't get the code). */
router.post(
  '/users/:id/verify-email',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const r = await User.updateOne({ _id: id }, { $set: { emailVerified: true } });
    if (!r.matchedCount) throw new HttpError(404, 'User not found');
    await logAction(req.userId, 'user.emailConfirmed', { user: id });
    res.json({ ok: true });
  })
);

/** A message from ChatApp Support (arrives in their Help → Support requests; they can reply). */
router.post(
  '/users/:id/message',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const { subject, text } = z.object({ subject: z.string().trim().min(3).max(120), text: z.string().trim().min(1).max(4000) }).parse(req.body);
    if (!(await User.exists({ _id: id }))) throw new HttpError(404, 'User not found');
    const ticket = await sendNotice(id, { subject, text, author: req.userId });
    await logAction(req.userId, 'user.messaged', { user: id, details: subject });
    res.status(201).json({ ticketId: String(ticket._id) });
  })
);

// ------------------------------------------------------------------ reports

const REASON_LABEL = { spam: 'spam', scam: 'scam or fraud', harassment: 'harassment', inappropriate: 'inappropriate content', impersonation: 'impersonation', other: 'a report' };

async function reportsOut(list) {
  const ids = list.map((r) => r.reported).filter(Boolean);
  const timesReported = new Map((await Report.aggregate([{ $match: { reported: { $in: ids } } }, { $group: { _id: '$reported', n: { $sum: 1 } } }])).map((r) => [String(r._id), r.n]));
  const reviewers = await namesFor(list.map((r) => r.reviewedBy));
  const convs = new Map((await Conversation.find({ _id: { $in: list.map((r) => r.conversation).filter(Boolean) } }, 'type name').lean()).map((c) => [String(c._id), c]));
  return list.map((r) => {
    const c = r.conversation && convs.get(String(r.conversation));
    return {
      id: String(r._id),
      reason: r.reason,
      details: r.details || '',
      status: r.status,
      createdAt: r.createdAt,
      reporter: personOut(r.reporter),
      reported: personOut(r.reported),
      timesReported: timesReported.get(String(r.reported?._id)) || 1,
      chat: c ? { type: c.type, name: c.type === 'group' ? c.name : null } : null,
      messages: r.messages || [],
      reviewedBy: r.reviewedBy ? reviewers.get(String(r.reviewedBy)) || 'Admin' : null,
      reviewedAt: r.reviewedAt || null,
      resolution: r.resolution?.action ? r.resolution : null,
    };
  });
}

const PEOPLE = 'name username email phone avatarUrl disabled disabledUntil';

router.get(
  '/reports',
  handle(async (req, res) => {
    const status = z.enum(['open', 'closed', 'dismissed', 'actioned', 'all']).catch('open').parse(req.query.status);
    const filter = status === 'all' ? {} : status === 'closed' ? { status: { $ne: 'open' } } : { status };
    if (req.query.reason && REASON_LABEL[req.query.reason]) filter.reason = req.query.reason;
    if (req.query.user && mongoose.isValidObjectId(req.query.user)) filter.reported = req.query.user;
    const [list, open, closed] = await Promise.all([
      Report.find(filter).sort({ createdAt: -1 }).limit(100).populate('reporter', PEOPLE).populate('reported', PEOPLE).lean(),
      Report.countDocuments({ status: 'open' }),
      Report.countDocuments({ status: { $ne: 'open' } }),
    ]);
    res.json({ reports: await reportsOut(list), counts: { open, closed } });
  })
);

const resolveSchema = z.object({
  action: z.enum(['dismissed', 'handled', 'warned', 'suspended', 'disabled']),
  days: z.number().int().min(1).max(365).optional(), // suspended
  note: z.string().trim().max(1000).optional(), // for the admins only
  // To the reported person (a warning / why their account is suspended): their Help → Support.
  message: z.string().trim().max(2000).optional(),
  notifyReporter: z.boolean().default(true),
  // Close the other open reports about the same person the same way.
  includeOthers: z.boolean().default(false),
});

/**
 * Handles a report: dismissed (nothing wrong), handled, warned (they get a message from
 * support), suspended for some days or disabled. The reporter can be told it was reviewed.
 */
router.post(
  '/reports/:id/resolve',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const body = resolveSchema.parse(req.body);
    if (body.action === 'suspended' && !body.days) throw new HttpError(400, 'Choose how long the suspension lasts');
    if (body.action === 'warned' && !body.message) throw new HttpError(400, 'Write the warning they will receive');
    const report = await Report.findById(id);
    if (!report) throw new HttpError(404, 'Report not found');
    if (report.status !== 'open') throw new HttpError(409, 'This report was already handled. Reopen it first to change the decision.');

    // What happens to the account
    if (body.action === 'suspended' || body.action === 'disabled') {
      await setAccess(req.userId, report.reported, { disabled: true, days: body.action === 'suspended' ? body.days : null, reason: `report: ${report.reason}` });
    }
    if (body.message && ['warned', 'suspended', 'disabled'].includes(body.action)) {
      await sendNotice(report.reported, { subject: body.action === 'warned' ? 'A warning about your account' : 'Your account', text: body.message, author: req.userId });
    }

    const reports = body.includeOthers ? await Report.find({ reported: report.reported, status: 'open' }) : [report];
    const status = body.action === 'dismissed' ? 'dismissed' : 'actioned';
    const told = new Set();
    for (const r of reports) {
      r.status = status;
      r.reviewedBy = req.userId;
      r.reviewedAt = new Date();
      r.resolution = { action: body.action, days: body.action === 'suspended' ? body.days : undefined, note: body.note, reporterTold: body.notifyReporter };
      await r.save();
      await logAction(req.userId, `report.${body.action}`, { user: r.reported, report: r._id, details: [body.days && `${body.days} days`, body.note].filter(Boolean).join(' · ') });
      // The reporter hears back (once per person), like WhatsApp's "we reviewed your report".
      if (body.notifyReporter && !told.has(String(r.reporter))) {
        told.add(String(r.reporter));
        const outcome =
          body.action === 'dismissed'
            ? 'We looked at it carefully and didn’t find that it breaks our rules, so no action was taken this time. If it happens again, report it again and you can block them at any time.'
            : 'We looked at it and took action on the account. Thank you for helping keep ChatApp safe.';
        await sendNotice(r.reporter, { subject: 'We reviewed your report', text: `Thanks for your report (${REASON_LABEL[r.reason]}). ${outcome}`, author: req.userId, topic: 'privacy' });
      }
    }
    tellAdmins('report').catch(() => {});
    res.json({ closed: reports.length });
  })
);

/** Opens a handled report again (the decision can then be changed; the account stays as it is). */
router.post(
  '/reports/:id/reopen',
  handle(async (req, res) => {
    const id = objectId.parse(req.params.id);
    const r = await Report.findByIdAndUpdate(id, { $set: { status: 'open' }, $unset: { resolution: 1, reviewedBy: 1, reviewedAt: 1 } }, { new: true });
    if (!r) throw new HttpError(404, 'Report not found');
    await logAction(req.userId, 'report.reopened', { user: r.reported, report: r._id });
    tellAdmins('report').catch(() => {});
    res.json({ ok: true });
  })
);

/** (Older app versions) close a report: dismissed or actioned, optionally disabling the account. */
router.patch(
  '/reports/:id',
  handle(async (req, res) => {
    const { status, disableUser } = z.object({ status: z.enum(['open', 'dismissed', 'actioned']), disableUser: z.boolean().default(false) }).parse(req.body);
    const report = await Report.findByIdAndUpdate(
      req.params.id,
      { $set: { status, reviewedBy: req.userId, reviewedAt: new Date(), resolution: { action: status === 'dismissed' ? 'dismissed' : disableUser ? 'disabled' : 'handled' } } },
      { new: true }
    );
    if (!report) throw new HttpError(404, 'Report not found');
    if (disableUser) await setAccess(req.userId, report.reported, { disabled: true, reason: `report: ${report.reason}` });
    await logAction(req.userId, `report.${status}`, { user: report.reported, report: report._id });
    res.json({ ok: true });
  })
);

// ------------------------------------------------------------------ money (wallets, commission)

router.use('/money', moneyAdmin);
router.use('/groups', groupsAdmin); // group payments: verifications, requests, disputes

// ------------------------------------------------------------------ activity log

router.get(
  '/log',
  handle(async (req, res) => {
    const before = req.query.before ? new Date(String(req.query.before)) : null;
    const list = await AdminLog.find(before && !Number.isNaN(+before) ? { createdAt: { $lt: before } } : {})
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    const names = await namesFor(list.flatMap((l) => [l.admin, l.user]));
    res.json({ log: list.map((l) => logOut(l, names)), hasMore: list.length === 50 });
  })
);

const csv = (v) => {
  const s = v == null ? '' : String(v instanceof Date ? v.toISOString() : v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

/** All accounts as a spreadsheet (CSV). */
router.get(
  '/export/users.csv',
  handle(async (_req, res) => {
    const users = await User.find({}, USER_LIST_FIELDS).sort({ createdAt: 1 }).lean();
    const lines = [['Name', 'Username', 'Email', 'Phone', 'Joined', 'Last seen', 'Email confirmed', 'Status', 'Suspended until'].join(',')];
    for (const u of users) {
      const st = statusOf(u);
      lines.push([u.name, u.username, u.email, u.phone, u.createdAt, u.lastSeen, u.emailVerified !== false ? 'yes' : 'no', st, st === 'suspended' ? u.disabledUntil : ''].map(csv).join(','));
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="chatapp-users-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send('﻿' + lines.join('\r\n')); // BOM so Excel reads names with accents correctly
  })
);

export default router;
